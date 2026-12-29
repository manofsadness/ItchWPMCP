<?php
// Standalone checks with no WordPress database or network.
if ( defined( 'ABSPATH' ) || PHP_SAPI !== 'cli' ) {
    exit( 1 );
}
define( 'ABSPATH', __DIR__ );
function add_action() {}
class WP_REST_Request extends ArrayObject {
    function get_param( $key ) { return $this[$key] ?? null; }
    function get_method() { return 'POST'; }
    function get_json_params() { return $this->getArrayCopy(); }
}
class WP_Error {}
function wp_json_encode( $data ) { return json_encode( $data ); }
function get_post_type( $id ) { return 'page'; }
function current_user_can( $cap, $id = null ) { return 'unfiltered_html' === $cap || 'edit_post' === $cap && 7 === $id; }
require dirname( __DIR__ ) . '/wordpress-plugin/itch-wpmcp-helper/itch-wpmcp-helper.php';
$item = array( 'id' => 'a123', 'elType' => 'container', 'elements' => array() );
if ( ! itch_wpmcp_can_edit_post( new WP_REST_Request( array( 'id' => 7 ) ) )
    || itch_wpmcp_can_edit_post( new WP_REST_Request( array( 'id' => 8 ) ) )
    || ! ( itch_wpmcp_validate_elementor_data( null ) instanceof WP_Error )
    || ! ( itch_wpmcp_validate_elementor_data( array( $item, $item ) ) instanceof WP_Error )
    || 1 !== itch_wpmcp_validate_elementor_data( array( $item ) )['element_count'] ) {
    exit( 1 );
}
function wp_generate_password() { return 'fixture'; }
function wp_slash( $value ) { return is_array( $value ) ? array_map( 'wp_slash', $value ) : addslashes( $value ); }
function get_post_meta( $id, $key, $single ) { return $GLOBALS['meta'][ $key ] ?? ''; }
function update_post_meta( $id, $key, $value ) {
    $GLOBALS['meta'][ $key ] = map_unslash( $value );
    return true;
}
function map_unslash( $value ) { return is_array( $value ) ? array_map( 'map_unslash', $value ) : stripslashes( $value ); }
$meta = array( '_elementor_data' => json_encode( array( 'text' => 'A "quote" and \backslash' ) ) );
itch_wpmcp_create_elementor_backup( 7 );
if ( itch_wpmcp_get_elementor_backups( 7 )[0]['data'] !== $meta['_elementor_data'] ) {
    exit( 1 );
}
define( 'WPSEO_VERSION', 'fixture' );
define( 'RANK_MATH_VERSION', 'fixture' );
function sanitize_text_field( $text ) { return trim( $text ); }
function delete_post_meta( $id, $key ) { unset( $GLOBALS['meta'][ $key ] ); }
$meta['rank_math_robots'] = array( 'nofollow', 'index' );
foreach ( array( 'rankmath', 'yoast' ) as $provider ) {
    $request = new WP_REST_Request( array( 'id' => 7, 'provider' => $provider,
        'fields' => array( 'title' => 'Fixture', 'indexing' => 'noindex' ) ) );
    $result = itch_wpmcp_seo( $request );
    if ( $result instanceof WP_Error || 'Fixture' !== $result['fields']['title'] ) exit( 1 );
    $request['fields'] = array( 'unknown' => 'blocked' );
    if ( ! ( itch_wpmcp_seo( $request ) instanceof WP_Error ) ) exit( 1 );
}
if ( array( 'nofollow', 'noindex' ) !== $meta['rank_math_robots'] || '1' !== $meta['_yoast_wpseo_meta-robots-noindex'] ) exit( 1 );
function get_post_field() { return 'old'; }
function parse_blocks( $markup ) { return array( array( 'blockName' => $markup, 'innerBlocks' => array() ) ); }
function serialize_blocks( $blocks ) { return $blocks[0]['blockName']; }
function has_blocks() { return true; }
$request = new WP_REST_Request( array( 'id' => 7, 'path' => array( 0 ), 'markup' => 'new' ) );
if ( ! ( itch_wpmcp_blocks( $request ) instanceof WP_Error ) ) exit( 1 );
$request['expectedHash'] = hash( 'sha256', 'old' );
if ( 'new' !== itch_wpmcp_blocks( $request )['content'] ) exit( 1 );
echo "SEO and block checks passed. ";
echo "Helper permission and validation checks passed.\n";
