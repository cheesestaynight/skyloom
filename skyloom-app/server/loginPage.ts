/** The login page is static and has no inline script or style, so the strict CSP can stay on. */
export const LOGIN_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><title>Skyloom: Sign in</title><link rel="stylesheet" href="/login.css"></head>
<body><main class="box"><img class="mark" src="/logo-mark.svg" alt="" width="56" height="56"><h1>Skyloom</h1><p class="sub">Sign in to continue</p>
<form id="f" autocomplete="on"><label for="u">Username</label><input id="u" name="username" autocomplete="username" required autofocus>
<label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required>
<button type="submit">Sign in</button><div id="msg" role="alert" aria-live="polite"></div></form></main><script src="/login.js"></script></body></html>`;

export const LOGIN_CSS = `:root{--bg:#f4f3fb;--panel:#ffffff;--field:#ffffff;--ink:#14112b;--muted:#5b5678;--line:#e2e0f0;--btn:#4630c8;--btn-hover:#3b25b8;--accent:#4630c8;--bad:#b3261e;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#060914;--panel:#0f1324;--field:#0b0f20;--ink:#f4f3fb;--muted:#9aa0c0;--line:#232847;--btn:#6a58f0;--btn-hover:#5845e0;--accent:#8be9ff;--bad:#ff9d9d;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:15px/1.55 -apple-system,"Segoe UI",Roboto,system-ui,sans-serif}
.box{width:min(380px,92vw);background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:32px}
h1{margin:0 0 4px;font-family:Georgia,"Times New Roman",serif;font-weight:600;font-size:1.7rem;letter-spacing:-.01em}.mark{display:block;margin:0 0 16px;border-radius:14px}.sub{margin:0 0 20px;color:var(--muted)}
label{display:block;font-size:.87rem;color:var(--muted);margin:14px 0 5px}
input{width:100%;padding:11px 13px;border-radius:10px;border:1px solid var(--line);background:var(--field);color:inherit;font:inherit}
input:focus,button:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
button{margin-top:20px;width:100%;padding:11px;border:0;border-radius:10px;background:var(--btn);color:#fff;font:inherit;font-weight:600;cursor:pointer}
button:hover{background:var(--btn-hover)}
button:disabled{opacity:.5;cursor:not-allowed}#msg{min-height:1.4em;margin-top:12px;color:var(--bad);font-size:.9rem}#msg.ok{color:var(--accent)}#msg a{color:var(--accent)}`;

export const LOGIN_JS = `const f=document.getElementById('f'),m=document.getElementById('msg'),b=f.querySelector('button');
f.addEventListener('submit',async(e)=>{e.preventDefault();m.textContent='';b.disabled=true;
try{const r=await fetch('/api/login',{method:'POST',headers:{'content-type':'application/json','x-requested-with':'skyloom'},
body:JSON.stringify({user:f.username.value,password:f.password.value})});
if(r.ok){location.replace('/');return}
m.textContent=r.status===429?'Too many failed attempts. Try again in a few minutes.':'Wrong username or password.'}
catch{m.textContent='Could not reach the server.'}
b.disabled=false;f.password.value=''});`;

/**
 * Password reset page. The one-time token travels in the URL fragment
 * (`/reset#token=...`), which browsers never send to the server, so it stays out of
 * request logs; the script copies it into the form and strips it from the address bar.
 * It is only ever posted, over the same CSRF-guarded JSON route style as login.
 */
export const RESET_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="apple-touch-icon" href="/apple-touch-icon.png"><title>Skyloom: Reset password</title><link rel="stylesheet" href="/login.css"></head>
<body><main class="box"><img class="mark" src="/logo-mark.svg" alt="" width="56" height="56"><h1>Skyloom</h1><p class="sub">Set a new password for the admin account. The reset token works once.</p>
<form id="f" autocomplete="off"><label for="t">Reset token</label><input id="t" name="token" type="password" autocomplete="off" required autofocus>
<label for="p">New password (at least 10 characters)</label><input id="p" name="password" type="password" autocomplete="new-password" minlength="10" required>
<label for="c">Repeat new password</label><input id="c" name="confirm" type="password" autocomplete="new-password" minlength="10" required>
<button type="submit">Set new password</button><div id="msg" role="alert" aria-live="polite"></div></form></main><script src="/reset.js"></script></body></html>`;

export const RESET_JS = `const f=document.getElementById('f'),m=document.getElementById('msg'),b=f.querySelector('button');
const fromHash=new URLSearchParams(location.hash.slice(1)).get('token');
if(fromHash){f.token.value=fromHash;history.replaceState(null,'',location.pathname);f.password.focus()}
f.addEventListener('submit',async(e)=>{e.preventDefault();m.textContent='';m.className='';b.disabled=true;
if(f.password.value!==f.confirm.value){m.textContent='Passwords do not match.';b.disabled=false;return}
try{const r=await fetch('/api/reset-password',{method:'POST',headers:{'content-type':'application/json','x-requested-with':'skyloom'},
body:JSON.stringify({token:f.token.value,password:f.password.value,confirm:f.confirm.value})});
if(r.ok){m.className='ok';m.innerHTML='Password updated. <a href="/login">Sign in</a>';f.token.value='';f.password.value='';f.confirm.value='';return}
m.textContent=r.status===429?'Too many attempts. Try again later.':r.status===400?'Password must be at least 10 characters and match its repeat.':'This reset link is invalid or has already been used.'}
catch{m.textContent='Could not reach the server.'}
b.disabled=false;f.password.value='';f.confirm.value=''});`;
