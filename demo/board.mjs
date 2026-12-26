// The pages of the fake app that people see in the demo and in the videos: a sign-in form and a small project board.
const page = (title, body, script = "") => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title}</title><style>
:root{color-scheme:light dark;--ink:light-dark(#1b1f27,#eceef2);--soft:light-dark(#5b6472,#a4abb7);--line:light-dark(#dfe3e9,#343942);--card:light-dark(#fff,#22252b)}
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,sans-serif;background:light-dark(#f3f5f8,#191b1f);color:var(--ink)}
header{display:flex;justify-content:space-between;align-items:center;padding:14px 36px;background:var(--card);border-bottom:1px solid var(--line);font-weight:600}
header span{font-weight:400;color:var(--soft)}main{max-width:660px;padding:36px}h1{margin:0 0 4px;font-size:30px;line-height:1.2}
h2{margin:32px 0 10px;font-size:15px}p{margin:0;color:var(--soft)}#note{padding:18px 20px;border:1px solid var(--line);border-radius:8px;background:var(--card);font-size:19px;color:var(--ink);transition:background 1.2s}
#note.new{background:light-dark(#fff1c9,#4d3f17);transition:none}label{display:block;margin:0 0 6px;font-weight:500}
input{width:100%;padding:10px 12px;border:1px solid light-dark(#b9c0cb,#565d69);border-radius:6px;font:inherit;color:inherit;background:var(--card)}
button{padding:9px 16px;border:0;border-radius:6px;font:inherit;font-weight:500;background:light-dark(#23314f,#dfe6f5);color:light-dark(#fff,#1a2540);cursor:pointer}
form{display:flex;gap:10px;margin:14px 0 0}form.in{display:grid;gap:16px;max-width:340px;margin-top:24px}ul{margin:0;padding:0;list-style:none}
li{display:flex;justify-content:space-between;align-items:center;min-height:46px;border-bottom:1px solid var(--line)}li button{padding:5px 12px;background:transparent;color:inherit;border:1px solid var(--line)}
</style>${body}<script>${script}</script></html>`;

export const signIn = () =>
  page(
    "Sign in to Acme",
    `<header>Acme</header><main><h1>Sign in</h1><form class="in" method="post"><div><label for="email">Email</label><input id="email" name="email"></div>
<div><label for="password">Password</label><input id="password" name="password" type="password"></div><div><button>Sign in</button></div></form></main>`,
  );

export const board = (me) => {
  const name = me[0].toUpperCase() + me.slice(1);
  return page(
    `Acme (${name})`,
    `<header>Acme <span>${name}</span></header><main><h1>Website launch</h1><p>Project of Alice</p>
<h2>Latest note</h2><div id="note" aria-live="polite"></div>
${me === "alice" ? `<form id="write"><input id="text" aria-label="Note" placeholder="Write a note" autocomplete="off"><button>Save</button></form>` : ""}
<h2>Members</h2><ul id="members"></ul></main>`,
    `const $=(i)=>document.getElementById(i),me=${JSON.stringify(me)},api=(p,o)=>fetch("/api/projects/1"+p,o);
async function load(){const d=await(await fetch("/api/board")).json();$("note").textContent=d.text;
$("members").replaceChildren(...d.members.map((m)=>{const l=document.createElement("li"),n=m[0].toUpperCase()+m.slice(1);l.append(n);
if(me==="alice"&&m!==me){const b=document.createElement("button");b.textContent="Remove";b.setAttribute("aria-label","Remove "+n);
b.onclick=async()=>{await api("/members/"+m[0],{method:"DELETE"});load()};l.append(b)}return l}))}
new EventSource("/api/projects/1/events").onmessage=(e)=>{$("note").textContent=JSON.parse(e.data).text;$("note").className="new";setTimeout(()=>$("note").className="",700)};
if($("write"))$("write").onsubmit=async(e)=>{e.preventDefault();const text=$("text").value;$("text").value="";
await api("",{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({text})})};load()`,
  );
};
