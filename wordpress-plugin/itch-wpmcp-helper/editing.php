<?php
defined( 'ABSPATH' ) || exit;

add_action( 'rest_api_init', static function () {
	foreach ( array( 'seo', 'blocks', 'page_settings' ) as $tool ) {
		register_rest_route( 'itch-wpmcp/v1', '/' . $tool . '/(?P<id>\d+)', array(
			'methods' => 'GET, POST',
			'permission_callback' => 'itch_wpmcp_can_edit_post',
			'callback' => 'itch_wpmcp_' . $tool,
		) );
	}
	register_rest_route( 'itch-wpmcp/v1', '/replace-image/(?P<id>\d+)', array(
		'methods' => 'POST',
		'permission_callback' => static fn( $req ) => current_user_can( 'upload_files' )
			&& current_user_can( 'edit_post', (int) $req['id'] )
			&& current_user_can( 'edit_post', absint( $req['sourceId'] ) ),
		'callback' => 'itch_wpmcp_replace_image',
	) );
	register_rest_route( 'itch-wpmcp/v1', '/kit', array(
		'methods' => 'GET',
		'permission_callback' => static fn() => current_user_can( 'edit_posts' ),
		'callback' => static function () {
			if ( ! defined( 'ELEMENTOR_VERSION' ) ) {
				return new WP_Error( 'inactive', 'Elementor unavailable.', array( 'status' => 409 ) );
			}
			$settings = get_post_meta( (int) get_option( 'elementor_active_kit' ), '_elementor_page_settings', true );
			return array_intersect_key( (array) $settings, array_flip( array(
				'system_colors', 'custom_colors', 'system_typography', 'custom_typography',
			) ) );
		},
	) );
} );

function itch_wpmcp_replace_image( $req ) {
	$id = (int) $req['id'];
	$source = absint( $req['sourceId'] );
	$mime = get_post_mime_type( $source );
	if ( true !== $req->get_param( 'confirmReplace' ) || $id === $source ||
		! wp_attachment_is_image( $id ) || ! wp_attachment_is_image( $source ) ||
		! in_array( $mime, array( 'image/jpeg', 'image/png', 'image/webp' ), true ) || get_post_mime_type( $id ) !== $mime ) {
		return new WP_Error( 'invalid', 'Confirm two distinct same-format images.', array( 'status' => 400 ) );
	}
	$file = realpath( get_attached_file( $source ) ?: '/missing' );
	$root = realpath( wp_get_upload_dir()['basedir'] );
	if ( ! $root || ! $file || 0 !== strpos( $file, $root . DIRECTORY_SEPARATOR ) ||
		! is_file( $file ) || filesize( $file ) > 10485760 || wp_get_image_mime( $file ) !== $mime ) {
		return new WP_Error( 'invalid_source', 'Expected a local image up to 10 MB.', array( 'status' => 400 ) );
	}
	$old = get_attached_file( $id );
	$metadata = wp_get_attachment_metadata( $id );
	$previous = wp_get_attachment_url( $id );
	$bytes = file_get_contents( $file );
	if ( ! $old || ! $metadata || ! $bytes ) {
		return new WP_Error( 'invalid_image', 'Image unavailable.', array( 'status' => 409 ) );
	}
	$upload = wp_upload_bits( basename( $file ), null, $bytes );
	if ( $upload['error'] || ! update_attached_file( $id, $upload['file'] ) ) {
		return new WP_Error( 'upload_failed', 'Image copy failed.', array( 'status' => 500 ) );
	}
	require_once ABSPATH . 'wp-admin/includes/image.php';
	try {
		$new = wp_generate_attachment_metadata( $id, $upload['file'] );
		if ( empty( $new['file'] ) ) {
			throw new RuntimeException();
		}
		wp_update_attachment_metadata( $id, $new );
		if ( wp_get_attachment_metadata( $id ) !== $new ) {
			throw new RuntimeException();
		}
	} catch ( Throwable $error ) {
		update_attached_file( $id, $old );
		wp_update_attachment_metadata( $id, $metadata );
		return new WP_Error( 'failed', 'Image generation failed. Verify restored attachment.', array( 'status' => 500 ) );
	}
	return array( 'id' => $id, 'previousUrl' => $previous, 'url' => wp_get_attachment_url( $id ) );
}

function itch_wpmcp_page_settings( $req ) {
	$id = (int) $req['id'];
	if ( 'POST' === $req->get_method() ) {
		$source = absint( $req->get_param( 'sourceId' ) );
		if ( ! $source || ! current_user_can( 'edit_post', $source ) || 'page' !== get_post_type( $source )
			|| 'page' !== get_post_type( $id ) || 'draft' !== get_post_status( $id )
			|| get_post_meta( $id, '_elementor_page_settings', true ) ) {
			return new WP_Error( 'invalid_copy', 'Expected editable source and fresh draft.', array( 'status' => 403 ) );
		}
		$settings = get_post_meta( $source, '_elementor_page_settings', true );
		if ( $settings && ! update_post_meta( $id, '_elementor_page_settings', wp_slash( $settings ) ) ) {
			return new WP_Error( 'copy_failed', 'Could not save page settings.', array( 'status' => 500 ) );
		}
	}
	return array( 'builder' => 'builder' === get_post_meta( $id, '_elementor_edit_mode', true ) );
}

function itch_wpmcp_seo( $req ) {
	$id = (int) $req['id'];
	$providers = array();
	if ( defined( 'WPSEO_VERSION' ) ) {
		$providers['yoast'] = array( '_yoast_wpseo_title', '_yoast_wpseo_metadesc', '_yoast_wpseo_canonical', '_yoast_wpseo_focuskw', '_yoast_wpseo_meta-robots-noindex' );
	}
	if ( defined( 'RANK_MATH_VERSION' ) ) {
		$providers['rankmath'] = array( 'rank_math_title', 'rank_math_description', 'rank_math_canonical_url', 'rank_math_focus_keyword', 'rank_math_robots' );
	}
	$name = $req->get_param( 'provider' ) ?: ( count( $providers ) === 1 ? key( $providers ) : '' );
	if ( ! isset( $providers[ $name ] ) ) {
		return new WP_Error( 'select_provider', 'Choose an active provider: ' . implode( ', ', array_keys( $providers ) ), array( 'status' => 400 ) );
	}
	$keys = array_combine( array( 'title', 'description', 'canonical', 'keyword', 'indexing' ), $providers[ $name ] );
	$fields = array_map( static fn( $key ) => get_post_meta( $id, $key, true ), $keys );
	$robots = $fields['indexing'];
	$fields['indexing'] = 'yoast' === $name ? ( array( '1' => 'noindex', '2' => 'index' )[ $robots ] ?? 'default' )
		: ( array_values( array_intersect( (array) $robots, array( 'index', 'noindex' ) ) )[0] ?? 'default' );
	if ( 'POST' === $req->get_method() ) {
		$changes = $req->get_param( 'fields' );
		if ( ! is_array( $changes ) || ! $changes || array_diff_key( $changes, $keys ) ) {
			return new WP_Error( 'fields', 'Invalid SEO fields.', array( 'status' => 400 ) );
		}
		foreach ( $changes as $field => $value ) {
			if ( ! is_string( $value ) || ( 'canonical' === $field && '' !== $value && ! preg_match( '#^https?://#i', $value ) )
				|| ( 'indexing' === $field && ! in_array( $value, array( 'default', 'index', 'noindex' ), true ) ) ) {
				return new WP_Error( 'value', 'Invalid SEO value.', array( 'status' => 400 ) );
			}
			$fields[ $field ] = 'canonical' === $field ? esc_url_raw( $value ) : sanitize_text_field( $value );
		}
		foreach ( $changes as $field => $_ ) {
			$value = $fields[ $field ];
			if ( 'indexing' === $field ) {
				if ( 'yoast' === $name ) {
					$value = array( 'default' => '', 'index' => '2', 'noindex' => '1' )[ $value ];
				} else {
					$value = array_values( array_diff( (array) $robots, array( '', 'index', 'noindex' ) ) );
					if ( 'default' !== $fields[ $field ] ) {
						$value[] = $fields[ $field ];
					}
				}
			}
			$key = $keys[ $field ];
			if ( '' === $value || array() === $value ) {
				delete_post_meta( $id, $key );
				$value = '';
			} else {
				update_post_meta( $id, $key, wp_slash( $value ) );
			}
			if ( get_post_meta( $id, $key, true ) !== $value ) {
				return new WP_Error( 'seo_save', 'Check partial SEO changes.', array( 'status' => 500 ) );
			}
		}
	}
	return array( 'provider' => $name, 'fields' => $fields );
}

function itch_wpmcp_blocks( $req ) {
	$id = (int) $req['id'];
	$raw = get_post_field( 'post_content', $id, 'raw' );
	$blocks = parse_blocks( $raw );
	$hash = hash( 'sha256', $raw );
	if ( 'GET' === $req->get_method() ) {
		return array( 'hash' => $hash, 'blocks' => $blocks );
	}
	$args = $req->get_json_params();
	if ( ( $args['expectedHash'] ?? null ) !== $hash || 'builder' === get_post_meta( $id, '_elementor_edit_mode', true ) ) {
		return new WP_Error( 'conflict', 'Content changed or owned by Elementor.', array( 'status' => 409 ) );
	}
	$path = $args['path'] ?? null;
	$markup = $args['markup'] ?? null;
	if ( ! is_array( $path ) || ! $path || ! is_string( $markup ) || ! has_blocks( $markup ) ) {
		return new WP_Error( 'invalid', 'Expected a block path and serialized block.', array( 'status' => 400 ) );
	}
	$replacement = parse_blocks( trim( $markup ) );
	if ( 1 !== count( $replacement ) || empty( $replacement[0]['blockName'] ) || serialize_blocks( $replacement ) !== trim( $markup ) ) {
		return new WP_Error( 'invalid', 'Use one canonical serialized block.', array( 'status' => 400 ) );
	}
	$list =& $blocks;
	foreach ( $path as $index ) {
		if ( ! is_int( $index ) || empty( $list[ $index ]['blockName'] ) ) {
			return new WP_Error( 'invalid', 'Unknown block path.', array( 'status' => 400 ) );
		}
		$block =& $list[ $index ];
		$list =& $block['innerBlocks'];
	}
	$block = $replacement[0];
	$content = serialize_blocks( $blocks );
	if ( false === ( $args['dryRun'] ?? true ) ) {
		$result = wp_update_post( wp_slash( array( 'ID' => $id, 'post_content' => $content ) ), true );
		if ( is_wp_error( $result ) ) {
			return $result;
		}
		if ( get_post_field( 'post_content', $id, 'raw' ) !== $content ) {
			return new WP_Error( 'verification', 'Check stored block content.', array( 'status' => 500 ) );
		}
	}
	return array( 'content' => $content, 'dryRun' => $args['dryRun'] ?? true );
}
