// The small public page people land on from the "Unsubscribe" link in a workflow email.
import { DEFAULT_BRAND } from './email.ts';

type State = 'confirm' | 'done' | 'invalid' | 'test';

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function unsubscribePage(state: State, token: string) {
  const brand = esc(process.env.EMAIL_BRAND || DEFAULT_BRAND);
  const shop = esc(process.env.SHOP_URL || process.env.WOO_URL || '/');
  const content: Record<State, string> = {
    confirm: `<h1>Unsubscribe from our emails?</h1>
      <p>You'll stop getting marketing emails from ${brand}. Order confirmations and delivery updates from the store aren't affected.</p>
      <form method="post" action="/unsubscribe?t=${encodeURIComponent(token)}"><button type="submit">Unsubscribe</button></form>`,
    done: `<h1>You're unsubscribed</h1>
      <p>We won't send you any more marketing emails. Thanks for being part of the ${brand} story, and you're always welcome back.</p>
      <p><a href="${shop}">Visit the store</a></p>`,
    invalid: `<h1>This link doesn't work</h1>
      <p>It may have been copied only in part. To stop our emails, reply to any of them with "unsubscribe" and we'll take care of it.</p>`,
    test: `<h1>This is a test email</h1><p>Unsubscribe links work in real workflow emails. Nothing was changed.</p>`,
  };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Email preferences · ${brand}</title>
<style>
  body{margin:0;background:#fafafa;color:#171717;font:400 16px/26px 'Helvetica Neue',Helvetica,Arial,sans-serif}
  header{background:#141414;color:#fff;padding:20px 24px;font-weight:600;font-size:20px;letter-spacing:.02em}
  main{max-width:480px;margin:48px auto;padding:0 24px}
  h1{font-size:28px;line-height:34px;font-weight:600;margin:0 0 12px}
  p{color:#525252;margin:0 0 20px}
  a{color:#171717}
  button{height:44px;padding:0 20px;border:0;border-radius:8px;background:#b9121b;color:#fff;font:600 15px/20px inherit;cursor:pointer}
  button:hover{background:#9a0e15}
</style></head><body><header>${brand}</header><main>${content[state]}</main></body></html>`;
}
