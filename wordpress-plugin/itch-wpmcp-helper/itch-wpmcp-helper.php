<?php
/**
 * Plugin Name: ItchWPMCP Helper
 * Description: Safe local MCP support for Elementor backups, validated saves, widget discovery, and cache clearing.
 * Version: 1.2.0
 * Requires at least: 6.4
 * Requires PHP: 7.4
 * Author: ItchWPMCP
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

const ITCH_WPMCP_HELPER_VERSION = '1.2.0';
const ITCH_WPMCP_BACKUP_META    = '_itch_wpmcp_elementor_backups';
const ITCH_WPMCP_MAX_BACKUPS    = 5;
const ITCH_WPMCP_MAX_DATA_BYTES = 5242880;

require_once __DIR__ . '/editing.php';

add_action(
	'rest_api_init',
	function () {
		register_rest_route(
			'itch-wpmcp/v1',
			'/elementor/(?P<id>\d+)/layout',
			array(
				'methods'             => WP_REST_Server::READABLE,
				'permission_callback' => 'itch_wpmcp_can_edit_post',
				'callback'            => static function ( $request ) {
					$id = (int) $request['id'];
					return array(
						'_elementor_data'      => get_post_meta( $id, '_elementor_data', true ),
						'_elementor_edit_mode' => get_post_meta( $id, '_elementor_edit_mode', true ),
						'_elementor_version'   => get_post_meta( $id, '_elementor_version', true ),
					);
				},
			)
		);

		register_rest_route(
			'itch-wpmcp/v1',
			'/elementor/status',
			array(
				'methods'             => WP_REST_Server::READABLE,
				'callback'            => 'itch_wpmcp_elementor_status',
				'permission_callback' => static fn() => current_user_can( 'edit_posts' ),
			)
		);

		register_rest_route(
			'itch-wpmcp/v1',
			'/elementor/widgets',
			array(
				'methods'             => WP_REST_Server::READABLE,
				'callback'            => 'itch_wpmcp_elementor_widgets',
				'permission_callback' => static fn() => current_user_can( 'edit_posts' ),
			)
		);

		register_rest_route(
			'itch-wpmcp/v1',
			'/elementor/(?P<id>\d+)',
			array(
				'methods'             => WP_REST_Server::EDITABLE,
				'callback'            => 'itch_wpmcp_save_elementor',
				'permission_callback' => 'itch_wpmcp_can_edit_post',
			)
		);

		register_rest_route(
			'itch-wpmcp/v1',
			'/elementor/(?P<id>\d+)/backups',
			array(
				'methods'             => WP_REST_Server::READABLE,
				'callback'            => 'itch_wpmcp_list_elementor_backups',
				'permission_callback' => 'itch_wpmcp_can_edit_post',
			)
		);

		register_rest_route(
			'itch-wpmcp/v1',
			'/elementor/(?P<id>\d+)/restore',
			array(
				'methods'             => WP_REST_Server::EDITABLE,
				'callback'            => 'itch_wpmcp_restore_elementor_backup',
				'permission_callback' => 'itch_wpmcp_can_edit_post',
			)
		);
	}
);

function itch_wpmcp_can_edit_post( WP_REST_Request $request ): bool {
	$id = (int) $request['id'];
	return in_array( get_post_type( $id ), array( 'page', 'post' ), true )
		&& current_user_can( 'edit_post', $id )
		&& current_user_can( 'unfiltered_html' );
}

function itch_wpmcp_elementor_status(): WP_REST_Response {
	return rest_ensure_response(
		array(
			'helper_version'        => ITCH_WPMCP_HELPER_VERSION,
			'elementor_active'      => did_action( 'elementor/loaded' ) > 0,
			'elementor_version'     => defined( 'ELEMENTOR_VERSION' ) ? ELEMENTOR_VERSION : null,
			'elementor_pro_version' => defined( 'ELEMENTOR_PRO_VERSION' ) ? ELEMENTOR_PRO_VERSION : null,
			'max_backups'           => ITCH_WPMCP_MAX_BACKUPS,
		)
	);
}

function itch_wpmcp_elementor_widgets( WP_REST_Request $request ) {
	if ( ! class_exists( '\Elementor\Plugin' ) ) {
		return new WP_Error( 'elementor_inactive', 'Elementor is not active.', array( 'status' => 409 ) );
	}

	$include_controls = filter_var( $request->get_param( 'include_controls' ), FILTER_VALIDATE_BOOLEAN );
	$widgets          = array();

	foreach ( \Elementor\Plugin::$instance->widgets_manager->get_widget_types() as $widget ) {
		$item = array(
			'name'       => $widget->get_name(),
			'title'      => $widget->get_title(),
			'categories' => $widget->get_categories(),
		);

		if ( $include_controls ) {
			$item['controls'] = array();
			foreach ( $widget->get_controls() as $name => $control ) {
				$item['controls'][ $name ] = array_filter(
					array(
						'type'       => $control['type'] ?? null,
						'default'    => $control['default'] ?? null,
						'responsive' => $control['responsive'] ?? null,
					),
					static fn( $value ) => null !== $value
				);
			}
		}

		$widgets[] = $item;
	}

	return rest_ensure_response( array( 'count' => count( $widgets ), 'widgets' => $widgets ) );
}

function itch_wpmcp_save_elementor( WP_REST_Request $request ) {
	if ( ! class_exists( '\Elementor\Plugin' ) ) {
		return new WP_Error( 'elementor_inactive', 'Elementor is not active.', array( 'status' => 409 ) );
	}

	$post_id = (int) $request['id'];
	$post    = get_post( $post_id );
	$body    = $request->get_json_params();
	$data    = $body['data'] ?? null;

	if ( ! $post ) {
		return new WP_Error( 'post_not_found', 'Page or post not found.', array( 'status' => 404 ) );
	}
	if ( ! empty( $body['post_type'] ) && $body['post_type'] !== $post->post_type ) {
		return new WP_Error( 'post_type_mismatch', 'The requested post type does not match the stored post.', array( 'status' => 409 ) );
	}

	// Preserve the distinction between empty settings objects and arrays.
	$layout = json_decode( $request->get_body() )->data ?? null;
	if ( ! is_array( $layout ) ) {
		return new WP_Error( 'invalid_layout', 'Expected a layout array.', array( 'status' => 400 ) );
	}
	$validation = itch_wpmcp_validate_elementor_data( $data );
	if ( is_wp_error( $validation ) ) {
		return $validation;
	}

	$modified = mysql_to_rfc3339( $post->post_modified );
	if ( ! empty( $body['expected_modified'] ) && $body['expected_modified'] !== $modified ) {
		return new WP_Error(
			'edit_conflict',
			'The page changed after it was read. Read it again before saving.',
			array( 'status' => 409, 'modified' => $modified )
		);
	}

	$backup_id = itch_wpmcp_create_elementor_backup( $post_id );
	if ( is_wp_error( $backup_id ) ) {
		return $backup_id;
	}
	update_post_meta( $post_id, '_elementor_data', wp_slash( wp_json_encode( $layout ) ) );
	if ( get_post_meta( $post_id, '_elementor_data', true ) !== wp_json_encode( $layout ) ) {
		return new WP_Error( 'save_failed', 'Layout write could not be verified.', array( 'status' => 500 ) );
	}
	update_post_meta( $post_id, '_elementor_edit_mode', 'builder' );
	if ( defined( 'ELEMENTOR_VERSION' ) ) {
		update_post_meta( $post_id, '_elementor_version', ELEMENTOR_VERSION );
	}
	wp_update_post( array( 'ID' => $post_id ) );
	do_action( 'elementor/editor/after_save', $post_id, $data );
	$css_cleared = itch_wpmcp_clear_elementor_cache( $post_id );
	$updated     = get_post( $post_id );

	return rest_ensure_response(
		array(
			'id'          => $post_id,
			'modified'    => mysql_to_rfc3339( $updated->post_modified ),
			'backup_id'   => $backup_id,
			'css_cleared' => $css_cleared,
			'validation'  => $validation,
		)
	);
}

function itch_wpmcp_list_elementor_backups( WP_REST_Request $request ): WP_REST_Response {
	$backups = itch_wpmcp_get_elementor_backups( (int) $request['id'] );
	$items   = array_map(
		static fn( $backup ) => array(
			'id'                => $backup['id'],
			'created_gmt'       => $backup['created_gmt'],
			'elementor_version' => $backup['elementor_version'],
			'byte_size'         => strlen( $backup['data'] ),
		),
		$backups
	);
	return rest_ensure_response( array( 'backups' => $items ) );
}

function itch_wpmcp_restore_elementor_backup( WP_REST_Request $request ) {
	$post_id   = (int) $request['id'];
	$backup_id = (string) $request->get_param( 'backup_id' );

	foreach ( itch_wpmcp_get_elementor_backups( $post_id ) as $backup ) {
		if ( hash_equals( $backup['id'], $backup_id ) ) {
			$snapshot = itch_wpmcp_create_elementor_backup( $post_id );
			if ( is_wp_error( $snapshot ) ) {
				return $snapshot;
			}
			update_post_meta( $post_id, '_elementor_data', wp_slash( $backup['data'] ) );
			update_post_meta( $post_id, '_elementor_edit_mode', 'builder' );
			if ( get_post_meta( $post_id, '_elementor_data', true ) !== $backup['data'] ) {
				return new WP_Error( 'restore_failed', 'Layout restore failed.', array( 'status' => 500 ) );
			}
			wp_update_post( array( 'ID' => $post_id ) );
			itch_wpmcp_clear_elementor_cache( $post_id );
			return rest_ensure_response( array( 'id' => $post_id, 'restored_backup_id' => $backup_id ) );
		}
	}

	return new WP_Error( 'backup_not_found', 'Elementor backup not found.', array( 'status' => 404 ) );
}

function itch_wpmcp_validate_elementor_data( $data ) {
	if ( ! is_array( $data ) ) {
		return new WP_Error( 'invalid_elementor_data', 'Elementor data must be an array.', array( 'status' => 400 ) );
	}

	$encoded = wp_json_encode( $data );
	if ( false === $encoded || strlen( $encoded ) > ITCH_WPMCP_MAX_DATA_BYTES ) {
		return new WP_Error( 'elementor_data_too_large', 'Elementor data exceeds 5 MB.', array( 'status' => 413 ) );
	}

	$ids    = array();
	$count  = 0;
	$errors = array();
	$visit  = function ( $elements, $path = 'content' ) use ( &$visit, &$ids, &$count, &$errors ) {
		foreach ( $elements as $index => $element ) {
			++$count;
			$current = $path . '[' . $index . ']';
			if ( ! is_array( $element ) ) {
				$errors[] = $current . ' must be an object.';
				continue;
			}
			$element_type = $element['elType'] ?? '';
			if ( ! in_array( $element_type, array( 'section', 'column', 'container', 'widget' ), true ) ) {
				$errors[] = $current . '.elType is not supported.';
			}
			if ( 'widget' === $element_type && empty( $element['widgetType'] ) ) {
				$errors[] = $current . '.widgetType is required.';
			}
			$id = $element['id'] ?? '';
			if ( ! is_string( $id ) || '' === trim( $id ) ) {
				$errors[] = $current . '.id is required.';
			} elseif ( isset( $ids[ $id ] ) ) {
				$errors[] = $current . '.id is duplicated.';
			} else {
				$ids[ $id ] = true;
			}
			if ( isset( $element['elements'] ) && ! is_array( $element['elements'] ) ) {
				$errors[] = $current . '.elements must be an array.';
			} elseif ( ! empty( $element['elements'] ) ) {
				$visit( $element['elements'], $current . '.elements' );
			}
		}
	};
	$visit( $data );
	if ( $count > 5000 ) {
		$errors[] = 'Elementor data exceeds 5000 elements.';
	}

	if ( $errors ) {
		return new WP_Error( 'invalid_elementor_data', implode( ' ', array_slice( $errors, 0, 10 ) ), array( 'status' => 400 ) );
	}
	return array( 'element_count' => $count, 'byte_size' => strlen( $encoded ) );
}

function itch_wpmcp_create_elementor_backup( int $post_id ) {
	$backups   = itch_wpmcp_get_elementor_backups( $post_id );
	$backup_id = gmdate( 'YmdHis' ) . '-' . wp_generate_password( 6, false, false );
	array_unshift(
		$backups,
		array(
			'id'                => $backup_id,
			'created_gmt'       => gmdate( 'c' ),
			'elementor_version' => (string) get_post_meta( $post_id, '_elementor_version', true ),
			'data'              => (string) get_post_meta( $post_id, '_elementor_data', true ),
		)
	);
	$backups = array_slice( $backups, 0, ITCH_WPMCP_MAX_BACKUPS );
	if ( ! update_post_meta( $post_id, ITCH_WPMCP_BACKUP_META, wp_slash( $backups ) )
		|| itch_wpmcp_get_elementor_backups( $post_id ) !== $backups ) {
		return new WP_Error( 'backup_failed', 'Backup failed. Layout unchanged.', array( 'status' => 500 ) );
	}
	return $backup_id;
}

function itch_wpmcp_get_elementor_backups( int $post_id ): array {
	$backups = get_post_meta( $post_id, ITCH_WPMCP_BACKUP_META, true );
	return is_array( $backups ) ? $backups : array();
}

function itch_wpmcp_clear_elementor_cache( int $post_id ): bool {
	delete_post_meta( $post_id, '_elementor_css' );
	delete_post_meta( $post_id, '_elementor_element_cache' );
	clean_post_cache( $post_id );

	if ( class_exists( '\Elementor\Plugin' ) && isset( \Elementor\Plugin::$instance->files_manager ) ) {
		\Elementor\Plugin::$instance->files_manager->clear_cache();
		return true;
	}
	return false;
}
