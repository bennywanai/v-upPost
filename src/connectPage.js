import { PLATFORMS } from './platforms/rules.js';

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Hosted page where an end user links their social accounts to a profile. */
export function renderConnectPage({ token, profile, platforms, connected, drivers, message, error, redirectUrl }) {
  const rows = platforms
    .map((p) => {
      const acct = connected.get(p);
      const forms = drivers
        .available(p)
        .map((d) =>
          d.oauth
            ? `<p><a class="button" href="/oauth/${esc(p)}/start?token=${encodeURIComponent(token)}">${acct ? 'Reconnect' : 'Connect'} with ${esc(PLATFORMS[p].label)}</a></p>`
            : `
        <form method="post" action="/connect/${esc(p)}">
          <input type="hidden" name="token" value="${esc(token)}">
          <input type="hidden" name="driver" value="${esc(d.name)}">
          ${d.connectFields
            .map((f) => `<label>${esc(f.label)}<input name="${esc(f.name)}" type="${esc(f.type)}" autocomplete="off"></label>`)
            .join('')}
          <button>${d.name === 'mock' ? 'Connect (simulated)' : 'Connect'}</button>
        </form>`,
        )
        .join('');
      const disconnect = acct
        ? `<form method="post" action="/connect/${esc(p)}/disconnect">
             <input type="hidden" name="token" value="${esc(token)}">
             <button class="secondary">Disconnect</button>
           </form>`
        : '';
      return `
      <section>
        <h2>${esc(PLATFORMS[p].label)}
          ${acct ? `<span class="ok">Connected as ${esc(acct.handle)} (${esc(acct.driver)})</span>` : ''}</h2>
        ${forms || (acct ? '' : '<p class="muted">Not available on this server yet.</p>')}
        ${disconnect}
      </section>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect accounts · v-upPost</title>
<style>
  body{font:15px/1.5 system-ui,sans-serif;max-width:720px;margin:2rem auto;padding:0 1rem;color:#1b1b1f;background:#fafafa}
  h1{font-size:1.4rem} h2{font-size:1.05rem;display:flex;gap:.75rem;align-items:center;margin:0 0 .5rem}
  section{background:#fff;border:1px solid #e4e4e7;border-radius:10px;padding:1rem;margin:.75rem 0}
  form{display:flex;flex-wrap:wrap;gap:.5rem;align-items:end;margin:.25rem 0}
  label{display:flex;flex-direction:column;font-size:.8rem;color:#52525b}
  input{padding:.4rem .5rem;border:1px solid #d4d4d8;border-radius:6px;font:inherit}
  button{padding:.45rem .9rem;border:0;border-radius:6px;background:#2563eb;color:#fff;font:inherit;cursor:pointer}
  a.button{display:inline-block;padding:.45rem .9rem;border-radius:6px;background:#2563eb;color:#fff;text-decoration:none}
  button.secondary{background:#e4e4e7;color:#18181b}
  .ok{font-size:.8rem;font-weight:500;color:#15803d} .muted{color:#71717a}
  .msg{padding:.6rem .8rem;border-radius:6px;background:#dcfce7} .err{background:#fee2e2}
</style></head><body>
<h1>Connect social accounts to “${esc(profile.username)}”</h1>
${message ? `<p class="msg">${esc(message)}</p>` : ''}
${error ? `<p class="msg err">${esc(error)}</p>` : ''}
${rows}
${redirectUrl ? `<p><a href="${esc(redirectUrl)}">Done, return to app →</a></p>` : ''}
</body></html>`;
}
