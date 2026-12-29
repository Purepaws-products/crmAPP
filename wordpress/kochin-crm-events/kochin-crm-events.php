<?php
/**
 * Plugin Name: Kochin Jerky CRM events
 * Description: Tells the CRM about product views, carts, checkouts and orders, for the website funnel and unfinished-order reminders. Sends contact details only when the buyer ticks the box.
 * Version: 1.0.0
 * Author: Kochin Jerky
 * Requires Plugins: woocommerce
 */

if (!defined('ABSPATH')) {
    exit;
}

const KJCRM_OPTION = 'kjcrm_hook_url';
const KJCRM_COOKIE = 'kj_sid';

/* ---------- settings: one address, copied from the CRM (Insights > Website) ---------- */

add_action('admin_menu', function () {
    add_submenu_page('woocommerce', 'CRM events', 'CRM events', 'manage_woocommerce', 'kjcrm-events', 'kjcrm_settings_page');
});

add_action('admin_init', function () {
    register_setting('kjcrm', KJCRM_OPTION, array('type' => 'string', 'sanitize_callback' => 'esc_url_raw'));
});

function kjcrm_settings_page() {
    ?>
    <div class="wrap">
        <h1>CRM events</h1>
        <form method="post" action="options.php">
            <?php settings_fields('kjcrm'); ?>
            <p><label for="<?php echo esc_attr(KJCRM_OPTION); ?>">Address from the CRM (Insights &rarr; Website)</label></p>
            <p><input type="url" class="regular-text code" style="width:40em" id="<?php echo esc_attr(KJCRM_OPTION); ?>" name="<?php echo esc_attr(KJCRM_OPTION); ?>" value="<?php echo esc_attr(get_option(KJCRM_OPTION, '')); ?>"></p>
            <p>Leave empty to send nothing.</p>
            <?php submit_button(); ?>
        </form>
    </div>
    <?php
}

/* ---------- sending ---------- */

function kjcrm_session() {
    $sid = isset($_COOKIE[KJCRM_COOKIE]) ? sanitize_text_field(wp_unslash($_COOKIE[KJCRM_COOKIE])) : '';
    return preg_match('/^[A-Za-z0-9_-]{8,64}$/', $sid) ? $sid : '';
}

/** Fire and forget: the shop never waits for the CRM. */
function kjcrm_send(array $event) {
    $url = get_option(KJCRM_OPTION, '');
    if (!$url || empty($event['session'])) {
        return;
    }
    wp_remote_post($url, array(
        'blocking' => false,
        'timeout'  => 3,
        'headers'  => array('content-type' => 'application/json'),
        'body'     => wp_json_encode($event),
    ));
}

/** The team's own visits are left out. */
function kjcrm_skip() {
    return current_user_can('manage_woocommerce');
}

/* The browser posts here, so the CRM address stays on the server and cached pages still count. */
add_action('rest_api_init', function () {
    register_rest_route('kochin-crm/v1', '/event', array(
        'methods'             => 'POST',
        'permission_callback' => '__return_true',
        'callback'            => function (WP_REST_Request $request) {
            $in   = (array) $request->get_json_params();
            $kind = isset($in['kind']) ? sanitize_key($in['kind']) : '';
            if (!in_array($kind, array('view', 'checkout', 'contact'), true)) {
                return new WP_REST_Response(null, 400);
            }
            $text  = function ($key, $max) use ($in) {
                return isset($in[$key]) && is_string($in[$key]) ? mb_substr(sanitize_text_field($in[$key]), 0, $max) : null;
            };
            $event = array(
                'session' => kjcrm_session(),
                'kind'    => $kind,
                'product' => $text('product', 120),
                'value'   => kjcrm_cart_total(),
            );
            if ($kind === 'contact') {
                $event['consent'] = !empty($in['consent']);
                if ($event['consent']) {
                    $event['name']  = $text('name', 80);
                    $event['phone'] = $text('phone', 30);
                    $event['email'] = $text('email', 200);
                }
            }
            kjcrm_send($event);
            return new WP_REST_Response(null, 204);
        },
    ));
});

function kjcrm_cart_total() {
    if (function_exists('wc_load_cart') && function_exists('WC')) {
        if (null === WC()->cart) {
            wc_load_cart();
        }
        if (WC()->cart) {
            return (float) WC()->cart->get_total('edit');
        }
    }
    return null;
}

add_action('woocommerce_add_to_cart', function ($cart_item_key, $product_id) {
    if (kjcrm_skip()) {
        return;
    }
    kjcrm_send(array('session' => kjcrm_session(), 'kind' => 'cart', 'product' => get_the_title($product_id)));
}, 10, 2);

function kjcrm_purchase($order) {
    $order = $order instanceof WC_Order ? $order : wc_get_order($order);
    if (!$order || kjcrm_skip() || $order->get_meta('_kjcrm_sent')) {
        return;
    }
    kjcrm_send(array('session' => kjcrm_session(), 'kind' => 'purchase', 'order_ref' => $order->get_order_number(), 'value' => (float) $order->get_total()));
    $order->update_meta_data('_kjcrm_sent', 1);
    $order->save();
}
add_action('woocommerce_checkout_order_processed', 'kjcrm_purchase'); // classic checkout
add_action('woocommerce_store_api_checkout_order_processed', 'kjcrm_purchase'); // block checkout

/* ---------- in the browser ---------- */

add_action('wp_footer', function () {
    if (!get_option(KJCRM_OPTION, '') || !function_exists('is_product') || kjcrm_skip()) {
        return;
    }
    $page    = (is_product() ? 'product' : ((is_checkout() && !is_order_received_page()) ? 'checkout' : 'other'));
    $product = is_product() ? get_the_title() : '';
    ?>
    <script>
    (function () {
        var m = document.cookie.match(/(?:^|; )kj_sid=([A-Za-z0-9_-]+)/);
        var sid = m ? m[1] : '';
        if (!sid) {
            var a = new Uint8Array(16);
            (window.crypto || window.msCrypto).getRandomValues(a);
            sid = Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
        }
        document.cookie = 'kj_sid=' + sid + '; path=/; max-age=2592000; SameSite=Lax' + (location.protocol === 'https:' ? '; Secure' : '');

        var page = <?php echo wp_json_encode($page); ?>;
        var endpoint = <?php echo wp_json_encode(rest_url('kochin-crm/v1/event')); ?>;
        function send(body) {
            fetch(endpoint, { method: 'POST', credentials: 'same-origin', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(function () {});
        }
        if (page === 'product') send({ kind: 'view', product: <?php echo wp_json_encode($product); ?> });
        if (page !== 'checkout') return;
        send({ kind: 'checkout' });

        var host = document.querySelector('.wp-block-woocommerce-checkout') || document.querySelector('form.checkout');
        if (!host || !host.parentNode) return;
        var label = document.createElement('label');
        label.style.cssText = 'display:flex;gap:8px;align-items:flex-start;margin:0 0 16px';
        var box = document.createElement('input');
        box.type = 'checkbox';
        box.style.marginTop = '4px';
        var words = document.createElement('span');
        words.textContent = "Remind me by WhatsApp or email if I don't finish this order";
        label.appendChild(box);
        label.appendChild(words);
        host.parentNode.insertBefore(label, host);

        function field(ids) {
            for (var i = 0; i < ids.length; i++) {
                var el = document.getElementById(ids[i]);
                if (el && el.value) return el.value;
            }
            return '';
        }
        var timer, last = '';
        function contact() {
            clearTimeout(timer);
            timer = setTimeout(function () {
                var body = { kind: 'contact', consent: box.checked };
                if (box.checked) {
                    body.email = field(['billing_email', 'email']);
                    body.phone = field(['billing_phone', 'billing-phone', 'shipping-phone', 'phone']);
                    body.name = field(['billing_first_name', 'billing-first_name', 'shipping-first_name']);
                    if (!body.email && !body.phone) return;
                }
                var key = JSON.stringify(body);
                if (key === last || (!box.checked && !last)) return;
                last = key;
                send(body);
            }, 800);
        }
        box.addEventListener('change', contact);
        document.addEventListener('change', contact, true);
    })();
    </script>
    <?php
});
