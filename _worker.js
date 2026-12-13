const MAX_FILE_SIZE = 25 * 1024 * 1024;
const CHUNK_SIZE = 24 * 1024 * 1024;
const MAX_KEY_LENGTH = 128;

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const parts = url.pathname.split("/").filter(Boolean);

      if (url.pathname === "/upload") {
        if (request.method !== "POST") return response("Not found", 404);
        return handleUpload(request, env);
      }

      if (url.pathname === "/" || parts.length === 0) {
        if (url.pathname === "/" && request.method === "POST") return handleUpload(request, env);
        if (request.method !== "GET") return response("Method not allowed", 405);
        return html(rootHtml(Boolean(env.PASSWORD)));
      }

      let key;
      try {
        key = decodeURIComponent(parts[0]);
      } catch {
        return response("Not found", 404);
      }
      if (!key || encodeURIComponent(key).length > MAX_KEY_LENGTH) return response("Not found", 404);

      if (parts.length === 1) {
        if (request.method !== "GET") return response("Method not allowed", 405);
        const { metadata } = await env.FILE_KV.getWithMetadata(key);
        if (!metadata || metadata.state !== "ready") return response("Not found", 404);
        return html(manageHtml());
      }

      if (parts.length !== 2) return response("Not found", 404);
      const action = parts[1];

      if (action === "upload") return response("Not found", 404);
      if (action === "info" && request.method === "GET") {
        const { metadata } = await env.FILE_KV.getWithMetadata(key);
        if (!metadata || metadata.state !== "ready") return json({ exist: false }, 404);
        return json({
          exist: true,
          name: metadata.name,
          size: metadata.size,
          expiration: metadata.expiration || 0,
          once: Boolean(metadata.once)
        });
      }
      if (action === "download" && request.method === "GET") return download(env, key);
      if (action === "delete" && request.method === "POST") {
        const { metadata } = await env.FILE_KV.getWithMetadata(key);
        if (!metadata || metadata.state !== "ready") return response("Not found", 404);
        await deleteEntry(env, key, metadata);
        return response("ok");
      }
      return response("Not found", 404);
    } catch (error) {
      console.error("Request failed", error);
      return response("服务暂不可用，请稍后重试", 500);
    }
  }
};

function response(text, status = 200, headers = {}) {
  return new Response(text, { status, headers });
}

function html(content) {
  return response(obfuscateScripts(content), 200, { "Content-Type": "text/html;charset=utf-8" });
}

function obfuscateScripts(content) {
  return content.replace(/<script>([\s\S]*?)<\/script>/g, (_match, source) => {
    const bytes = new TextEncoder().encode(source);
    let binary = "";
    for (let index = 0; index < bytes.length; index++) binary += String.fromCharCode(bytes[index]);
    const encoded = btoa(binary);
    return `<script>(function(s){var a=atob(s),b=new Uint8Array(a.length);for(var i=0;i<a.length;i++)b[i]=a.charCodeAt(i);var x=document.createElement("script");x.textContent=new TextDecoder().decode(b);document.head.appendChild(x)})(${JSON.stringify(encoded)})</script>`;
  });
}

function json(value, status = 200) {
  return response(JSON.stringify(value), status, { "Content-Type": "application/json;charset=utf-8" });
}

async function deleteEntry(env, key, metadata) {
  if (metadata.storage === "chunks" || metadata.state === "uploading") {
    const count = Number.isInteger(metadata.chunkCount) ? metadata.chunkCount : 0;
    for (let index = 0; index < count; index++) {
      await env.FILE_KV.delete(`${key}_${index}`);
    }
  }
  await env.FILE_KV.delete(key);
}

async function download(env, key) {
  const { value, metadata } = await env.FILE_KV.getWithMetadata(key, "arrayBuffer");
  if (value === null || !metadata || metadata.state !== "ready") return response("Not found", 404);

  const headers = {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(metadata.name)}`,
    "Cache-Control": "no-store"
  };

  if (metadata.storage !== "chunks") {
    if (metadata.once) await env.FILE_KV.delete(key);
    return new Response(value, { headers });
  }

  if (metadata.once) await env.FILE_KV.delete(key);
  let index = 0;
  const stream = new ReadableStream({
    async pull(controller) {
      if (index >= metadata.chunkCount) {
        controller.close();
        return;
      }
      const chunkKey = `${key}_${index}`;
      const chunk = await env.FILE_KV.get(chunkKey, "arrayBuffer");
      if (chunk === null) {
        controller.error(new Error(`Missing file chunk ${index}`));
        return;
      }
      controller.enqueue(new Uint8Array(chunk));
      if (metadata.once) await env.FILE_KV.delete(chunkKey);
      index++;
      if (index === metadata.chunkCount) controller.close();
    },
    async cancel() {
      if (metadata.once) {
        for (let remaining = index; remaining < metadata.chunkCount; remaining++) {
          await env.FILE_KV.delete(`${key}_${remaining}`);
        }
      }
    }
  });
  headers["Content-Length"] = String(metadata.size);
  return new Response(stream, { headers });
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length > 1024 || b.length > 1024) return false;
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index++) {
    difference |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function validKey(key) {
  return typeof key === "string" && key.length > 0 && encodeURIComponent(key).length <= MAX_KEY_LENGTH;
}

function validFileName(name) {
  return typeof name === "string" && name.length > 0 && new TextEncoder().encode(name).length <= 512;
}

async function handleUpload(request, env) {
  const form = await request.formData();
  const action = form.get("action");
  const key = form.get("key");
  if (!validKey(key)) return response("分享码无效", 400);

  if (action === "single") {
    const file = form.get("file");
    const ttl = Number(form.get("ttl"));
    if (!file || typeof file.arrayBuffer !== "function" || !validFileName(file.name) || ![180, 900, 1800].includes(ttl)) {
      return response("上传信息无效", 400);
    }
    if (file.size > MAX_FILE_SIZE) return response("临时文件不能超过25MB", 413);
    const { metadata: oldMetadata } = await env.FILE_KV.getWithMetadata(key);
    if (oldMetadata) await deleteEntry(env, key, oldMetadata);
    const expiration = Math.floor(Date.now() / 1000) + ttl;
    await env.FILE_KV.put(key, await file.arrayBuffer(), {
      metadata: {
        state: "ready",
        storage: "single",
        name: file.name,
        size: file.size,
        ttl,
        expiration,
        once: form.get("once") === "true"
      },
      expirationTtl: ttl
    });
    return response("ok");
  }

  if (action === "begin") {
    const size = Number(form.get("size"));
    const name = form.get("name");
    const id = form.get("id");
    const password = form.get("password");
    if (!env.PASSWORD || !constantTimeEqual(password, env.PASSWORD)) return response("永久存储密码验证失败", 403);
    if (!Number.isSafeInteger(size) || size < 0 || !validFileName(name) ||
        typeof id !== "string" || !/^[a-zA-Z0-9-]{16,64}$/.test(id)) {
      return response("上传信息无效", 400);
    }
    const { metadata: oldMetadata } = await env.FILE_KV.getWithMetadata(key);
    if (oldMetadata) await deleteEntry(env, key, oldMetadata);
    const chunkCount = Math.ceil(size / CHUNK_SIZE);
    await env.FILE_KV.put(key, "", {
      metadata: { state: "uploading", uploadId: id, chunkCount, size, name }
    });
    return response("ok");
  }

  if (action === "chunk") {
    const id = form.get("id");
    const index = Number(form.get("index"));
    const chunk = form.get("chunk");
    const { metadata } = await env.FILE_KV.getWithMetadata(key);
    if (!metadata || metadata.state !== "uploading" || metadata.uploadId !== id ||
        !Number.isInteger(index) || index < 0 || index >= metadata.chunkCount ||
        !chunk || typeof chunk.arrayBuffer !== "function" ||
        chunk.size > CHUNK_SIZE || chunk.size !== Math.min(CHUNK_SIZE, metadata.size - index * CHUNK_SIZE)) {
      return response("分片上传信息无效", 400);
    }
    await env.FILE_KV.put(`${key}_${index}`, await chunk.arrayBuffer());
    return response("ok");
  }

  if (action === "finish") {
    const id = form.get("id");
    const ttl = Number(form.get("ttl"));
    const once = form.get("once") === "true";
    const { metadata } = await env.FILE_KV.getWithMetadata(key);
    if (!metadata || metadata.state !== "uploading" || metadata.uploadId !== id ||
        ![0, 180, 900, 1800].includes(ttl)) {
      return response("上传状态无效", 400);
    }
    for (let index = 0; index < metadata.chunkCount; index++) {
      if (await env.FILE_KV.get(`${key}_${index}`, "arrayBuffer") === null) {
        return response("分片不完整，请重试", 400);
      }
    }
    const details = form.get("name");
    if (!validFileName(details) || details !== metadata.name) return response("文件名无效", 400);
    const expiration = ttl ? Math.floor(Date.now() / 1000) + ttl : 0;
    await env.FILE_KV.put(key, "", {
      metadata: {
        state: "ready",
        storage: "chunks",
        uploadId: id,
        chunkCount: metadata.chunkCount,
        name: details,
        size: metadata.size,
        ttl,
        expiration,
        once
      },
      ...(ttl ? { expirationTtl: ttl } : {})
    });
    if (ttl) {
      for (let index = 0; index < metadata.chunkCount; index++) {
        const chunk = await env.FILE_KV.get(`${key}_${index}`, "arrayBuffer");
        if (chunk !== null) {
          await env.FILE_KV.put(`${key}_${index}`, chunk, { expirationTtl: ttl });
        }
      }
    }
    return response("ok");
  }

  if (action === "abort") {
    const id = form.get("id");
    const { metadata } = await env.FILE_KV.getWithMetadata(key);
    if (metadata?.state === "uploading" && metadata.uploadId === id) {
      for (let index = 0; index < metadata.chunkCount; index++) {
        await env.FILE_KV.delete(`${key}_${index}`);
      }
      await env.FILE_KV.delete(key);
    }
    return response("ok");
  }

  return response("Not found", 404);
}

function rootHtml(permanentEnabled) {
  const notice = `本站部署者可以查看并下载上传的文件，上传内容存在被查看或窃取的风险。请勿上传隐私、私密或敏感资料。
本项目适用于小文件临时分享；KV单文件最大25MB，最大存储量取决于 Cloudflare KV 配额。永久模式通过分片突破单文件限制，但仍受平台容量和请求限制。
仅供技术学习和个人自用研究。请勿存储、传播违法违规、色情、暴力、侵权或违反公序良俗的内容，也不得用于绕过监管或非法文件分发。使用者须遵守所在地法律法规，一切使用行为及后果由使用者本人承担；作者不承担滥用造成的法律责任、连带责任及间接损失。`;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#090d1c"><title>EdgeCache · 文件分享</title>
<style>
:root{color-scheme:light dark;--ink:#f4f6ff;--muted:#b3b9ce;--panel:rgba(12,17,36,.69);--edge:rgba(255,255,255,.17);--field:rgba(255,255,255,.09);--accent:#94a9ff;--accent2:#d5a5ff;--danger:#ffb4b4}
*{box-sizing:border-box}html{min-height:100%;font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}body{margin:0;min-height:100vh;padding:32px 18px;display:grid;place-items:center;background:#070a15;color:var(--ink);overflow-x:hidden}
body:before{content:"";position:fixed;inset:0;z-index:-1;background:radial-gradient(ellipse at 50% 45%,transparent 10%,rgba(4,6,16,.22) 100%),linear-gradient(180deg,rgba(5,8,19,.2),rgba(5,8,19,.55));pointer-events:none}
#s{position:fixed;inset:0;width:100%;height:100%;z-index:-2}
.wrap{width:min(100%,560px);animation:enter .8s cubic-bezier(.2,.8,.2,1) both}.bar{display:flex;align-items:center;justify-content:space-between;margin:0 3px 14px}.brand{display:flex;align-items:center;gap:11px;font-weight:720;letter-spacing:.02em}.mark{width:37px;height:37px;display:grid;place-items:center;border-radius:13px;background:linear-gradient(145deg,#8da8ff,#bd8df6);color:#10142b;box-shadow:0 7px 25px #788aff50}.sub{color:var(--muted);font-size:12px;margin-top:3px}.theme{border:1px solid var(--edge);background:var(--panel);color:var(--ink);border-radius:11px;padding:8px 10px;backdrop-filter:blur(16px);font-size:12px}
.card{position:relative;overflow:hidden;padding:clamp(23px,6vw,38px);border:1px solid var(--edge);border-radius:25px;background:var(--panel);backdrop-filter:blur(24px) saturate(135%);-webkit-backdrop-filter:blur(24px) saturate(135%);box-shadow:0 24px 80px #0005,inset 0 1px #ffffff15}.card:before{content:"";position:absolute;inset:0 18% auto;height:1px;background:linear-gradient(90deg,transparent,#ffffff90,transparent)}h1{font-size:clamp(24px,5vw,32px);letter-spacing:-.04em;margin:0 0 9px}.lead{color:var(--muted);font-size:14px;line-height:1.75;margin:0 0 27px}.label{display:block;color:#d9def1;font-size:13px;font-weight:600;margin:0 0 9px}.row{display:flex;gap:9px}.field,select{width:100%;min-width:0;border:1px solid var(--edge);border-radius:13px;background:var(--field);color:var(--ink);padding:14px 15px;font-size:15px;outline:none;transition:border-color .2s,box-shadow .2s}.field::placeholder{color:#969db4}.field:focus,select:focus{border-color:#9eafff;box-shadow:0 0 0 3px #8c9fff24}select option{background:#161b2c;color:#fff}.btn{border:0;border-radius:13px;padding:13px 17px;font-size:14px;font-weight:650;cursor:pointer;transition:transform .2s,filter .2s,box-shadow .2s}.btn:hover{transform:translateY(-2px);filter:brightness(1.08);box-shadow:0 9px 24px #04061350}.btn:active{transform:translateY(0)}.primary{background:linear-gradient(110deg,#8da8ff,#c39aff);color:#10142b}.quiet{border:1px solid var(--edge);background:var(--field);color:var(--ink)}.wide{width:100%;margin-top:19px;min-height:49px}.settings{display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-top:19px}.check{display:flex;align-items:center;gap:9px;padding:12px 13px;border:1px solid var(--edge);background:var(--field);border-radius:13px;color:var(--muted);font-size:13px}.check input{accent-color:#9eafff;width:16px;height:16px}.pass{margin-top:14px}.hidden{display:none!important}.state{min-height:20px;margin:12px 2px 0;color:var(--danger);font-size:13px;line-height:1.5}.result{padding:12px;border:1px solid #9faeff42;border-radius:13px;background:#8198ff12;word-break:break-all;color:#dfe4ff;font-size:13px;line-height:1.7}.notice{margin-top:17px;border-top:1px solid var(--edge);padding-top:15px}.notice summary{cursor:pointer;color:#d0d5e7;font-size:12px;font-weight:650;list-style:none}.notice summary::-webkit-details-marker{display:none}.notice summary:after{content:"＋";float:right;color:var(--accent)}.notice[open] summary:after{content:"－"}.notice p{white-space:pre-line;color:var(--muted);font-size:11px;line-height:1.8;margin:12px 0 0}.foot{margin-top:14px;text-align:center;color:#aab1c8b3;font-size:11px}
.theme-light{--ink:#181c30;--muted:#545b70;--panel:rgba(255,255,255,.74);--edge:rgba(37,44,75,.16);--field:rgba(255,255,255,.57);--accent:#485bb5;--danger:#a42c3e}.theme-light body{background:#e8eaf3}.theme-light body:before{background:linear-gradient(160deg,rgba(248,249,255,.49),rgba(227,230,245,.5))}.theme-light .mark{color:#fff}.theme-light .label{color:#333951}.theme-light .result{color:#303b75}.theme-light .notice summary{color:#30364e}.theme-light select option{background:#fff;color:#161b2c}
@keyframes enter{from{opacity:0;transform:translateY(18px) scale(.985);filter:blur(4px)}to{opacity:1;transform:none;filter:none}}@media(max-width:500px){body{padding:18px 13px}.settings{grid-template-columns:1fr}.row{gap:7px}.row .btn{padding-inline:12px}}@media(prefers-reduced-motion:reduce){*,*:before,*:after{animation-duration:.01ms!important;transition-duration:.01ms!important;scroll-behavior:auto!important}}
</style></head><body><canvas id="s" aria-hidden="true"></canvas>
<main class="wrap"><header class="bar"><div class="brand"><div class="mark">E</div><div>EdgeCache<div class="sub">轻量 · 私密 · 即刻分享</div></div></div><select class="theme" id="t" aria-label="颜色主题"><option value="system">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option></select></header>
<section class="card"><h1>把文件，轻松分享</h1><p class="lead">自定义或随机生成分享码，选择文件后即可上传。分享码就是访问凭证，请妥善保管。</p>
<label class="label" for="k">分享码</label><div class="row"><input class="field" id="k" maxlength="128" autocomplete="off" placeholder="输入自定义分享码"><button class="btn quiet" id="g" type="button">随机生成</button></div>
<div class="settings"><div><label class="label" for="f">选择文件</label><input class="field" id="f" type="file" style="padding:10px;font-size:12px"></div><div><label class="label" for="l">有效期</label><select id="l"><option value="180">3分钟</option><option value="900">15分钟</option><option value="1800" selected>30分钟</option>${permanentEnabled ? '<option value="0">永久（需密码）</option>' : ""}</select></div></div>
<div class="settings"><label class="check"><input id="o" type="checkbox">一次性下载，下载后删除</label><div id="hint" class="check">临时文件最大 25 MB</div></div>
${permanentEnabled ? '<div class="pass hidden" id="pwbox"><label class="label" for="pw">永久存储密码</label><input class="field" id="pw" type="password" autocomplete="current-password" placeholder="验证部署者设置的密码"><p class="sub">永久文件将分片保存在 KV 中，不受单文件 25 MB 限制。</p></div>' : ""}
<button id="u" class="btn primary wide" type="button">上传文件</button><div id="p" class="state" role="status" aria-live="polite"></div><div id="r" class="result hidden"></div>
<details class="notice" open><summary>用户须知与风险说明</summary><p>${escapeHtml(notice)}</p></details></section><div class="foot">文件由站点部署者托管 · 请勿上传敏感内容</div></main>
<script>
(()=>{const $=x=>document.getElementById(x),t=$("t"),b=document.documentElement;let v=localStorage.getItem("ec-theme")||"system";function theme(){b.classList.toggle("theme-light",v==="light"||(v==="system"&&matchMedia("(prefers-color-scheme: light)").matches));b.classList.toggle("theme-dark",v==="dark")}t.value=v;t.onchange=()=>{v=t.value;localStorage.setItem("ec-theme",v);theme()};matchMedia("(prefers-color-scheme: light)").addEventListener?.("change",theme);theme();
const chars=[..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()-_=+[]{}"],sets=[..."abcdefghijklmnopqrstuvwxyz",..."ABCDEFGHIJKLMNOPQRSTUVWXYZ",..."0123456789",..."!@#$%^&*()-_=+[]{}"];function rnd(a){const n=new Uint32Array(1);crypto.getRandomValues(n);return a[n[0]%a.length]}$("g").onclick=()=>{let a=sets.map(rnd);while(a.length<16)a.push(rnd(chars));for(let i=a.length-1;i;i--){let j=crypto.getRandomValues(new Uint32Array(1))[0]%(i+1);[a[i],a[j]]=[a[j],a[i]]}$("k").value=a.join("")};
const l=$("l"),q=$("pwbox"),f=$("f"),p=$("p"),r=$("r"),btn=$("u"),MAX=25*1024*1024,CH=24*1024*1024;function encoded(s){return encodeURIComponent(s)}l.onchange=()=>{if(q)q.classList.toggle("hidden",l.value!=="0");$("hint").textContent=l.value==="0"?"永久模式：可上传大文件":"临时文件最大 25 MB"};
function say(s){p.textContent=s}async function post(data){let z=await fetch("/upload",{method:"POST",body:data});if(!z.ok)throw Error(await z.text());return z}function form(o){let d=new FormData;for(let k in o)d.append(k,o[k]);return d}
btn.onclick=async()=>{let k=$("k").value.trim(),file=f.files[0],ttl=Number(l.value);r.classList.add("hidden");if(!k)return say("请输入或生成分享码");if(encoded(k).length>128)return say("分享码编码后最多 128 个字符");if(!file)return say("请选择需要上传的文件");if(ttl!==0&&file.size>MAX)return say("临时文件不能超过 25 MB，请选择永久模式");if(ttl===0&&!$("pw").value)return say("请输入永久存储密码");
btn.disabled=true;let id=crypto.randomUUID(),once=$("o").checked;try{if(ttl!==0){let d=form({action:"single",key:k,ttl,once});d.append("file",file);say("正在上传…");await post(d)}else{say("正在验证密码并准备分片…");await post(form({action:"begin",key:k,size:file.size,name:file.name,id,password:$("pw").value}));for(let i=0;i<Math.ceil(file.size/CH);i++){let d=form({action:"chunk",key:k,id,index:i});d.append("chunk",file.slice(i*CH,Math.min(file.size,(i+1)*CH)));await post(d);say("正在上传 "+Math.min(100,Math.round((i+1)*CH/file.size*100))+"%")}await post(form({action:"finish",key:k,id,ttl,once,name:file.name}))}
let url=location.origin+"/"+encoded(k)+"/";r.innerHTML='<b>上传完成</b><br><a href="'+url+'">打开分享页面</a><br><span>'+url+'</span>';r.classList.remove("hidden");say("上传成功，分享码："+k)}catch(e){let m=e.message||"上传失败，请稍后重试";if(ttl===0)try{let a=await fetch("/upload",{method:"POST",body:form({action:"abort",key:k,id})});if(!a.ok)throw Error(await a.text())}catch(x){console.error("Upload cleanup failed",x);m+="（临时分片清理失败）"}say(m)}finally{btn.disabled=false}};
document.addEventListener("dragover",e=>e.preventDefault());document.addEventListener("drop",e=>{e.preventDefault();if(e.dataTransfer.files.length){f.files=e.dataTransfer.files;say("已选择："+f.files[0].name)}});
const c=$("s"),g=c.getContext("webgl",{alpha:false,antialias:false});if(g){const vs="attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}";const fs="precision highp float;uniform vec2 r;uniform float t;float h(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1.,0.)),f.x),mix(h(i+vec2(0.,1.)),h(i+vec2(1.)),f.x),f.y);}float fb(vec2 p){float v=0.,a=.5;for(int i=0;i<5;i++){v+=a*n(p);p=mat2(1.62,1.18,-1.18,1.62)*p+13.7;a*=.51;}return v;}void main(){vec2 uv=gl_FragCoord.xy/r,p=(uv-.5)*vec2(r.x/r.y,1.);p+=vec2(sin(t*.018)*.012,cos(t*.014)*.009);vec3 c=vec3(.004,.008,.021);float a=dot(p,normalize(vec2(.88,.48))),b=dot(p,vec2(-.48,.88));vec2 q=vec2(a,b);float x=fb(q*2.05+vec2(t*.009,-t*.006)),y=fb(q*4.3+vec2(-t*.006,t*.008)+x*1.3);vec2 w=q+vec2((x-.48)*.46+(y-.5)*.17,(y-.48)*.31+sin(a*1.8+t*.018)*.045);float broad=exp(-pow((w.y-.025*sin(w.x*1.25))*2.15,2.));float ca=fb(w*vec2(2.1,5.4)+vec2(2.3,8.1)),cb=fb(w*vec2(4.5,10.5)-vec2(8.,3.));float density=broad*(.16+.84*smoothstep(.32,.76,ca*.66+cb*.34))*smoothstep(.24,.76,ca*.82+cb*.18);float h0=smoothstep(-.95,1.05,a+.16*(cb-.5));vec3 col=mix(vec3(.035,.34,.92),vec3(.12,.22,.88),smoothstep(0.,.32,h0));col=mix(col,vec3(.39,.12,.78),smoothstep(.18,.62,h0));col=mix(col,vec3(.72,.12,.58),smoothstep(.52,.88,h0));col=mix(col,vec3(1.,.43,.24),smoothstep(.82,1.,h0)*.72);c+=col*density*(.38+.72*smoothstep(.22,.7,ca*.72+cb*.28));float dust=smoothstep(.47,.79,fb(w*vec2(3.6,9.)+vec2(17.,-4.)))*broad;c*=1.-dust*.46;c+=vec3(.012,.018,.055)*fb(p*vec2(2.5,2.1)+vec2(5.,12.));c=pow(max(c,0.),vec3(.91));gl_FragColor=vec4(clamp(c,0.,1.),1.);}";function sh(type,src){let x=g.createShader(type);g.shaderSource(x,src);g.compileShader(x);if(!g.getShaderParameter(x,g.COMPILE_STATUS))throw Error(g.getShaderInfoLog(x));return x}try{let z=g.createProgram();g.attachShader(z,sh(g.VERTEX_SHADER,vs));g.attachShader(z,sh(g.FRAGMENT_SHADER,fs));g.linkProgram(z);if(!g.getProgramParameter(z,g.LINK_STATUS))throw Error(g.getProgramInfoLog(z));g.useProgram(z);let d=g.createBuffer();g.bindBuffer(g.ARRAY_BUFFER,d);g.bufferData(g.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),g.STATIC_DRAW);let a=g.getAttribLocation(z,"p");g.enableVertexAttribArray(a);g.vertexAttribPointer(a,2,g.FLOAT,false,0,0);let rr=g.getUniformLocation(z,"r"),tt=g.getUniformLocation(z,"t");function size(){let x=Math.min(devicePixelRatio||1,1.5);c.width=innerWidth*x;c.height=innerHeight*x;g.viewport(0,0,c.width,c.height);g.uniform2f(rr,c.width,c.height)}addEventListener("resize",size);size();function draw(x){g.uniform1f(tt,x*.001*3);g.drawArrays(g.TRIANGLE_STRIP,0,4);if(!matchMedia("(prefers-reduced-motion: reduce)").matches)requestAnimationFrame(draw)}requestAnimationFrame(draw)}catch(e){console.error(e);c.remove()}}
})();
</script></body></html>`;
}

function manageHtml() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#090d1c"><title>分享文件 · EdgeCache</title>
<style>
:root{color-scheme:light dark;--ink:#f4f6ff;--muted:#b3b9ce;--panel:rgba(12,17,36,.69);--edge:rgba(255,255,255,.17);--field:rgba(255,255,255,.09);--accent:#94a9ff}
*{box-sizing:border-box}body{margin:0;min-height:100vh;padding:32px 18px;display:grid;place-items:center;background:#070a15;color:var(--ink);font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;overflow-x:hidden}body:before{content:"";position:fixed;inset:0;z-index:-1;background:radial-gradient(ellipse at 50% 45%,transparent 10%,rgba(4,6,16,.22) 100%),linear-gradient(180deg,rgba(5,8,19,.2),rgba(5,8,19,.55));pointer-events:none}#s{position:fixed;inset:0;width:100%;height:100%;z-index:-2}.wrap{width:min(100%,520px);animation:enter .8s cubic-bezier(.2,.8,.2,1) both}.bar{display:flex;align-items:center;justify-content:space-between;margin:0 3px 14px}.brand{display:flex;align-items:center;gap:11px;font-weight:720}.mark{width:37px;height:37px;display:grid;place-items:center;border-radius:13px;background:linear-gradient(145deg,#8da8ff,#bd8df6);color:#10142b}.sub{color:var(--muted);font-size:12px;margin-top:3px}.theme{border:1px solid var(--edge);background:var(--panel);color:var(--ink);border-radius:11px;padding:8px 10px;backdrop-filter:blur(16px);font-size:12px}.card{position:relative;overflow:hidden;padding:clamp(23px,6vw,38px);border:1px solid var(--edge);border-radius:25px;background:var(--panel);backdrop-filter:blur(24px) saturate(135%);box-shadow:0 24px 80px #0005,inset 0 1px #ffffff15}.card:before{content:"";position:absolute;inset:0 18% auto;height:1px;background:linear-gradient(90deg,transparent,#ffffff90,transparent)}h1{font-size:clamp(24px,5vw,31px);letter-spacing:-.04em;margin:0 0 9px}.lead{color:var(--muted);font-size:14px;line-height:1.75;margin:0 0 24px}.info{padding:19px;border:1px solid var(--edge);border-radius:17px;background:var(--field);margin-bottom:20px}.name{font-size:16px;font-weight:650;overflow-wrap:anywhere}.meta{color:var(--muted);font-size:12px;line-height:1.8;margin-top:8px}.pill{display:inline-flex;align-items:center;margin-top:11px;padding:5px 9px;border:1px solid #9faeff42;border-radius:99px;background:#8198ff12;color:#dfe4ff;font-size:11px}.actions{display:grid;gap:10px}.btn{display:block;width:100%;border:0;border-radius:13px;padding:14px 16px;font-size:14px;font-weight:650;text-align:center;text-decoration:none;cursor:pointer;transition:transform .2s,filter .2s}.btn:hover{transform:translateY(-2px);filter:brightness(1.08)}.primary{background:linear-gradient(110deg,#8da8ff,#c39aff);color:#10142b}.quiet{border:1px solid var(--edge);background:var(--field);color:var(--ink)}.danger{border:1px solid #ff8e9b46;background:#ff657116;color:#ffc0c5}.foot{margin-top:14px;text-align:center;color:#aab1c8b3;font-size:11px}.theme-light{--ink:#181c30;--muted:#545b70;--panel:rgba(255,255,255,.74);--edge:rgba(37,44,75,.16);--field:rgba(255,255,255,.57)}.theme-light body{background:#e8eaf3}.theme-light body:before{background:linear-gradient(160deg,rgba(248,249,255,.49),rgba(227,230,245,.5))}.theme-light .pill{color:#303b75}.theme-light select option{background:#fff;color:#161b2c}@keyframes enter{from{opacity:0;transform:translateY(18px) scale(.985);filter:blur(4px)}to{opacity:1;transform:none;filter:none}}@media(prefers-reduced-motion:reduce){*,*:before,*:after{animation-duration:.01ms!important;transition-duration:.01ms!important}}
</style></head><body><canvas id="s" aria-hidden="true"></canvas><main class="wrap"><header class="bar"><div class="brand"><div class="mark">E</div><div>EdgeCache<div class="sub">文件分享空间</div></div></div><select class="theme" id="t" aria-label="颜色主题"><option value="system">跟随系统</option><option value="light">浅色</option><option value="dark">深色</option></select></header><section class="card"><h1>分享文件</h1><p class="lead">持有此链接的任何人都可以访问文件，请谨慎转发。</p><div class="info"><div class="name" id="n">正在读取文件信息…</div><div class="meta" id="m"></div><div class="pill" id="x"></div></div><div class="actions"><a class="btn primary" id="d">下载文件</a><button class="btn quiet" id="c">复制分享链接</button><button class="btn danger" id="z">删除文件</button></div><div class="foot" id="s0"></div></section><div class="foot">EdgeCache · 请勿上传敏感内容</div></main>
<script>
(()=>{const $=x=>document.getElementById(x),t=$("t"),b=document.documentElement;let v=localStorage.getItem("ec-theme")||"system";function theme(){b.classList.toggle("theme-light",v==="light"||(v==="system"&&matchMedia("(prefers-color-scheme: light)").matches));b.classList.toggle("theme-dark",v==="dark")}t.value=v;t.onchange=()=>{v=t.value;localStorage.setItem("ec-theme",v);theme()};matchMedia("(prefers-color-scheme: light)").addEventListener?.("change",theme);theme();let base=location.pathname.replace(/\\/+$/,""),url=location.origin+base+"/",fmt=n=>n<1024?n+" B":n<1048576?(n/1024).toFixed(1)+" KB":(n/1048576).toFixed(2)+" MB";async function info(){let q=await fetch(base+"/info");if(!q.ok)throw Error("无法读取文件信息");let a=await q.json();$("n").textContent=a.name;$("m").textContent="文件大小："+fmt(a.size);$("x").textContent=a.once?"一次性下载 · 下载后删除":a.expiration?"有效期至 "+new Date(a.expiration*1000).toLocaleString("zh-CN"):"永久保存";$("d").href=base+"/download"}info().catch(e=>{$("n").textContent=e.message;$("d").classList.add("hidden")});$("c").onclick=async()=>{try{await navigator.clipboard.writeText(url);$("s0").textContent="分享链接已复制"}catch{$("s0").textContent=url}};$("z").onclick=async()=>{if(!confirm("确定删除此文件吗？"))return;let q=await fetch(base+"/delete",{method:"POST"});if(q.ok){$("n").textContent="文件已删除";document.querySelector(".actions").classList.add("hidden")}else $("s0").textContent="删除失败，请重试"};
const c=$("s"),g=c.getContext("webgl",{alpha:false,antialias:false});if(g){const vs="attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}";const fs="precision highp float;uniform vec2 r;uniform float t;float h(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1.,0.)),f.x),mix(h(i+vec2(0.,1.)),h(i+vec2(1.)),f.x),f.y);}float fb(vec2 p){float v=0.,a=.5;for(int i=0;i<5;i++){v+=a*n(p);p=mat2(1.62,1.18,-1.18,1.62)*p+13.7;a*=.51;}return v;}void main(){vec2 uv=gl_FragCoord.xy/r,p=(uv-.5)*vec2(r.x/r.y,1.);p+=vec2(sin(t*.018)*.012,cos(t*.014)*.009);vec3 c=vec3(.004,.008,.021);float a=dot(p,normalize(vec2(.88,.48))),b=dot(p,vec2(-.48,.88));vec2 q=vec2(a,b);float x=fb(q*2.05+vec2(t*.009,-t*.006)),y=fb(q*4.3+vec2(-t*.006,t*.008)+x*1.3);vec2 w=q+vec2((x-.48)*.46+(y-.5)*.17,(y-.48)*.31+sin(a*1.8+t*.018)*.045);float broad=exp(-pow((w.y-.025*sin(w.x*1.25))*2.15,2.));float ca=fb(w*vec2(2.1,5.4)+vec2(2.3,8.1)),cb=fb(w*vec2(4.5,10.5)-vec2(8.,3.));float density=broad*(.16+.84*smoothstep(.32,.76,ca*.66+cb*.34))*smoothstep(.24,.76,ca*.82+cb*.18);float h0=smoothstep(-.95,1.05,a+.16*(cb-.5));vec3 col=mix(vec3(.035,.34,.92),vec3(.12,.22,.88),smoothstep(0.,.32,h0));col=mix(col,vec3(.39,.12,.78),smoothstep(.18,.62,h0));col=mix(col,vec3(.72,.12,.58),smoothstep(.52,.88,h0));col=mix(col,vec3(1.,.43,.24),smoothstep(.82,1.,h0)*.72);c+=col*density*(.38+.72*smoothstep(.22,.7,ca*.72+cb*.28));float dust=smoothstep(.47,.79,fb(w*vec2(3.6,9.)+vec2(17.,-4.)))*broad;c*=1.-dust*.46;c+=vec3(.012,.018,.055)*fb(p*vec2(2.5,2.1)+vec2(5.,12.));c=pow(max(c,0.),vec3(.91));gl_FragColor=vec4(clamp(c,0.,1.),1.);}";function sh(type,src){let x=g.createShader(type);g.shaderSource(x,src);g.compileShader(x);if(!g.getShaderParameter(x,g.COMPILE_STATUS))throw Error(g.getShaderInfoLog(x));return x}try{let z=g.createProgram();g.attachShader(z,sh(g.VERTEX_SHADER,vs));g.attachShader(z,sh(g.FRAGMENT_SHADER,fs));g.linkProgram(z);if(!g.getProgramParameter(z,g.LINK_STATUS))throw Error(g.getProgramInfoLog(z));g.useProgram(z);let d=g.createBuffer();g.bindBuffer(g.ARRAY_BUFFER,d);g.bufferData(g.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),g.STATIC_DRAW);let a=g.getAttribLocation(z,"p");g.enableVertexAttribArray(a);g.vertexAttribPointer(a,2,g.FLOAT,false,0,0);let rr=g.getUniformLocation(z,"r"),tt=g.getUniformLocation(z,"t");function size(){let x=Math.min(devicePixelRatio||1,1.5);c.width=innerWidth*x;c.height=innerHeight*x;g.viewport(0,0,c.width,c.height);g.uniform2f(rr,c.width,c.height)}addEventListener("resize",size);size();function draw(x){g.uniform1f(tt,x*.001*3);g.drawArrays(g.TRIANGLE_STRIP,0,4);if(!matchMedia("(prefers-reduced-motion: reduce)").matches)requestAnimationFrame(draw)}requestAnimationFrame(draw)}catch(e){console.error(e);c.remove()}}
})();
</script></body></html>`;
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}
