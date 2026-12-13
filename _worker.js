const TEMP_TTLS = new Set([180, 900, 1800]);
const MAX_FILE_SIZE = 25 * 1024 * 1024;
const PART_SIZE = 10 * 1024 * 1024;
const STAGING_TTL = 86400;

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const parts = url.pathname.split("/");
      if (parts[0] !== "") return notFound();
      parts.shift();
      if (parts[parts.length - 1] === "") parts.pop();
      if (parts.some((part) => !part)) return notFound();

      if (parts.length === 0) {
        if (request.method === "GET") return htmlResponse(inputHtml(!!env.PASSWORD));
        if (request.method === "POST") return handleUpload(request, env);
        return notFound();
      }
      if (parts.length > 2) return notFound();

      let key;
      try {
        key = decodeURIComponent(parts[0]);
      } catch {
        return notFound();
      }
      if (!key || parts[0].length > 128) return notFound();

      const record = await readRecord(env.FILE_KV, key);
      if (!record) return notFound();

      if (parts.length === 1) {
        if (request.method !== "GET") return notFound();
        return htmlResponse(shareHtml(key, url.origin));
      }

      if (parts[1] === "info" && request.method === "GET") {
        return jsonResponse({
          exist: true,
          name: record.name || "",
          size: record.size || 0,
          ttl: record.ttl || 0,
          expiration: record.expiration || 0,
          oneTime: !!record.oneTime
        });
      }
      if (parts[1] === "download" && request.method === "GET") {
        return downloadRecord(env.FILE_KV, key, record);
      }
      if (parts[1] === "delete" && request.method === "POST") {
        await deleteRecord(env.FILE_KV, key, record);
        return new Response("ok");
      }
      return notFound();
    } catch (error) {
      console.error("Request failed", error);
      return new Response("请求失败，请稍后重试", { status: 500 });
    }
  }
};

async function handleUpload(request, env) {
  if (!env.FILE_KV) return new Response("未配置 FILE_KV", { status: 500 });

  let form;
  try {
    form = await request.formData();
  } catch {
    return new Response("无效的上传请求", { status: 400 });
  }

  const action = form.get("action");
  const key = String(form.get("key") || "").trim();
  if (!key || key === "." || key === ".." || encodeURIComponent(key).length > 128) {
    return new Response("分享码不能为空，且编码后不得超过128个字符", { status: 400 });
  }

  if (action === "begin") {
    const ttl = Number(form.get("ttl"));
    const password = String(form.get("password") || "");
    if (ttl !== 0 && !TEMP_TTLS.has(ttl)) {
      return new Response("无效的有效期", { status: 400 });
    }
    if (ttl === 0 && (!env.PASSWORD || password !== env.PASSWORD)) {
      return new Response("永久模式密码验证失败或未启用", { status: 403 });
    }

    const size = Number(form.get("size"));
    const name = String(form.get("name") || "file");
    const chunks = Number(form.get("chunks"));
    const oneTime = form.get("oneTime") === "true";
    if (!Number.isSafeInteger(size) || size < 0 ||
        !Number.isSafeInteger(chunks) || chunks < 1 ||
        chunks !== Math.max(1, Math.ceil(size / PART_SIZE)) ||
        name.length > 1024) {
      return new Response("无效的文件信息", { status: 400 });
    }
    if (ttl !== 0 && size > MAX_FILE_SIZE) {
      return new Response("临时文件不能超过25MiB", { status: 413 });
    }

    const uploadId = crypto.randomUUID();
    const stage = {
      uploadId, size, name, ttl, oneTime, chunks
    };
    await env.FILE_KV.put(stageMetaKey(key, uploadId), JSON.stringify(stage), {
      expirationTtl: STAGING_TTL
    });
    return jsonResponse({ uploadId });
  }

  const uploadId = String(form.get("uploadId") || "");
  if (!/^[\da-f-]{36}$/i.test(uploadId)) {
    return new Response("无效的上传会话", { status: 400 });
  }
  const stageValue = await env.FILE_KV.get(stageMetaKey(key, uploadId));
  if (!stageValue) return new Response("上传会话已过期，请重新上传", { status: 410 });

  let stage;
  try {
    stage = JSON.parse(stageValue);
  } catch {
    return new Response("上传会话数据无效", { status: 400 });
  }
  if (stage.ttl === 0 &&
      (!env.PASSWORD || String(form.get("password") || "") !== env.PASSWORD)) {
    return new Response("永久模式密码验证失败或未启用", { status: 403 });
  }

  if (action === "chunk") {
    const index = Number(form.get("index"));
    const part = form.get("part");
    if (!Number.isSafeInteger(index) || index < 0 || index >= stage.chunks ||
        !part || typeof part.arrayBuffer !== "function") {
      return new Response("无效的文件分片", { status: 400 });
    }
    const expectedSize = index === stage.chunks - 1
      ? stage.size - PART_SIZE * index
      : PART_SIZE;
    if (part.size !== expectedSize) return new Response("文件分片大小不匹配", { status: 400 });
    await env.FILE_KV.put(stagePartKey(key, uploadId, index), await part.arrayBuffer(), {
      expirationTtl: STAGING_TTL
    });
    return new Response("ok");
  }

  if (action === "abort") {
    await removeStagedUpload(env.FILE_KV, key, uploadId, stage.chunks);
    return new Response("ok");
  }

  if (action !== "finish") return new Response("未知上传操作", { status: 404 });

  const partsTtlOptions = stage.ttl ? { expirationTtl: stage.ttl + 60 } : {};
  const indexTtlOptions = stage.ttl ? { expirationTtl: stage.ttl } : {};
  const oldRecord = await readRecord(env.FILE_KV, key);
  const finalParts = [];
  try {
    for (let index = 0; index < stage.chunks; index++) {
      const stagedPart = await env.FILE_KV.get(stagePartKey(key, uploadId, index), "arrayBuffer");
      const expectedSize = index === stage.chunks - 1
        ? stage.size - PART_SIZE * index
        : PART_SIZE;
      if (!stagedPart || stagedPart.byteLength !== expectedSize) {
        throw new Error("上传分片缺失或不完整");
      }
      const finalKey = filePartKey(key, uploadId, index);
      await env.FILE_KV.put(finalKey, stagedPart, partsTtlOptions);
      finalParts.push(finalKey);
    }

    const manifest = {
      name: stage.name,
      size: stage.size,
      ttl: stage.ttl,
      expiration: stage.ttl ? Math.floor(Date.now() / 1000) + stage.ttl : 0,
      oneTime: stage.oneTime,
      uploadId,
      chunks: stage.chunks
    };
    await env.FILE_KV.put(key, JSON.stringify(manifest), {
      ...indexTtlOptions,
      metadata: { storage: "index" }
    });
  } catch (error) {
    await Promise.all(finalParts.map((partKey) => env.FILE_KV.delete(partKey)));
    throw error;
  }

  const warning = await cleanupOldParts(env.FILE_KV, key, oldRecord, uploadId);
  await removeStagedUpload(env.FILE_KV, key, uploadId, stage.chunks);
  return jsonResponse({ ok: true, warning });
}

async function readRecord(kv, key) {
  const result = await kv.getWithMetadata(key);
  if (!result || !result.metadata) return null;

  const metadata = result.metadata;
  if (metadata.storage !== "index") {
    return { ...metadata, legacy: true };
  }
  if (typeof result.value !== "string") return null;

  let manifest;
  try {
    manifest = JSON.parse(result.value);
  } catch {
    return null;
  }
  if (!manifest || typeof manifest !== "object" ||
      !Number.isSafeInteger(manifest.chunks) || manifest.chunks < 1 ||
      !/^[\da-f-]{36}$/i.test(manifest.uploadId || "")) {
    return null;
  }
  return manifest;
}

async function downloadRecord(kv, key, record) {
  const headers = {
    "Content-Type": "application/octet-stream",
    "Content-Disposition": contentDisposition(record.name || "download")
  };
  let body;

  if (record.legacy) {
    const result = await kv.getWithMetadata(key, "arrayBuffer");
    if (!result || !result.value) return notFound();
    body = result.value;
  } else {
    const chunks = [];
    for (let index = 0; index < record.chunks; index++) {
      const part = await kv.get(filePartKey(key, record.uploadId, index), "arrayBuffer");
      if (!part) return new Response("文件分片缺失", { status: 500 });
      chunks.push(part);
    }
    body = new Blob(chunks);
  }

  if (record.oneTime) await deleteRecord(kv, key, record);
  return new Response(body, { headers });
}

async function deleteRecord(kv, key, record) {
  await kv.delete(key);
  if (record.legacy || !record.uploadId) return;
  const removals = [];
  for (let index = 0; index < record.chunks; index++) {
    removals.push(kv.delete(filePartKey(key, record.uploadId, index)));
  }
  await Promise.all(removals);
}

async function cleanupOldParts(kv, key, oldRecord, currentUploadId) {
  if (!oldRecord || oldRecord.legacy || !oldRecord.uploadId ||
      oldRecord.uploadId === currentUploadId) return "";
  try {
    const removals = [];
    for (let index = 0; index < oldRecord.chunks; index++) {
      removals.push(kv.delete(filePartKey(key, oldRecord.uploadId, index)));
    }
    await Promise.all(removals);
    return "";
  } catch (error) {
    console.error("Unable to remove replaced file fragments", error);
    return "新文件已保存，但旧文件分片未能全部清理。";
  }
}

async function removeStagedUpload(kv, key, uploadId, chunks) {
  const removals = [kv.delete(stageMetaKey(key, uploadId))];
  for (let index = 0; index < chunks; index++) {
    removals.push(kv.delete(stagePartKey(key, uploadId, index)));
  }
  await Promise.all(removals);
}

function stageMetaKey(key, uploadId) {
  return `${key}_stage_${uploadId}_meta`;
}

function stagePartKey(key, uploadId, index) {
  return `${key}_stage_${uploadId}_${index}`;
}

function filePartKey(key, uploadId, index) {
  return `${key}_${index}_${uploadId}`;
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json;charset=utf-8" }
  });
}

function htmlResponse(html) {
  return new Response(html, {
    headers: { "Content-Type": "text/html;charset=utf-8" }
  });
}

function notFound() {
  return new Response("404", { status: 404 });
}

function contentDisposition(name) {
  const safeName = name.replace(/[\r\n"]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${safeName.replace(/[^\x20-\x7E]/g, "_")}"; filename*=UTF-8''${encoded}`;
}

function safeScriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

function clientSource(fn, shortName) {
  return fn.toString()
    .replace(/\n[ \t]*/g, " ")
    .replace(new RegExp(`^function\\s+${fn.name}\\b`), `function ${shortName}`);
}

function inputHtml(allowPermanent) {
  const permanentOption = allowPermanent
    ? '<option value="0">永久（需验证密码）</option>'
    : "";
  const passwordInput = allowPermanent
    ? '<label class="field-label" id="passwordWrap" hidden>永久模式密码<input id="password" type="password" autocomplete="current-password" placeholder="输入部署者设置的密码"></label>'
    : "";

  return pageLayout("EdgeCache · 文件分享", `
    <section class="card entry-card">
      <div class="eyebrow"><span class="pulse"></span> PRIVATE FILE SPACE</div>
      <h1>轻松分享，<span class="gradient-text">即刻抵达</span></h1>
      <p class="lead">用一个分享码，为文件创建专属空间。</p>
      <label class="field-label" for="key">分享码</label>
      <div class="key-row">
        <input id="key" class="text-input" type="text" maxlength="128" placeholder="输入自定义分享码" autocomplete="off">
        <button id="generate" class="button button-glass" type="button">随机生成</button>
      </div>
      <button id="openSpace" class="button button-soft" type="button">打开分享空间</button>
      <div class="divider"><span>上传新文件</span></div>
      <label class="field-label" for="file">选择要分享的文件</label>
      <label class="drop-zone" for="file">
        <span class="upload-icon">↑</span>
        <strong id="fileName">点击选择文件</strong>
        <span id="fileHint">临时文件最大 25 MiB</span>
      </label>
      <input id="file" type="file" class="visually-hidden">
      <div class="options-grid">
        <label class="field-label" for="ttl">文件有效期
          <select id="ttl" class="text-input">
            <option value="180">3 分钟</option>
            <option value="900">15 分钟</option>
            <option value="1800" selected>30 分钟</option>
            ${permanentOption}
          </select>
        </label>
        ${passwordInput}
      </div>
      <label class="check-row"><input id="oneTime" type="checkbox"><span>一次性下载：服务端返回文件后删除</span></label>
      <button id="upload" class="button button-primary" type="button">上传并创建分享空间</button>
      <div id="progress" class="progress" role="status" aria-live="polite"></div>
    </section>
  `, `(${clientSource(rootClient, "u")})(${safeScriptJson(allowPermanent)});`);
}

function shareHtml(key, origin) {
  const basePath = `/${encodeURIComponent(key)}`;
  const shareUrl = `${origin}${basePath}/`;
  return pageLayout("文件空间 · EdgeCache", `
    <section class="card share-card">
      <a class="back-link" href="/">← 返回上传入口</a>
      <div class="eyebrow"><span class="pulse"></span> YOUR FILE SPACE</div>
      <h1>文件空间</h1>
      <p class="lead">文件已准备好，分享链接即可交付。</p>
      <div class="file-panel">
        <div class="file-symbol">▤</div>
        <div class="file-details">
          <strong id="fileName">正在读取文件信息…</strong>
          <span id="fileSize"></span>
        </div>
      </div>
      <p id="expiry" class="expiry"></p>
      <p id="oneTimeInfo" class="one-time-info" hidden>这是一次性下载文件，服务端返回文件后会尝试删除。</p>
      <div class="actions">
        <button id="download" class="button button-primary" type="button">下载文件</button>
        <button id="share" class="button button-glass" type="button">复制分享链接</button>
        <button id="delete" class="button button-danger" type="button">删除文件</button>
      </div>
      <div id="message" class="progress" role="status" aria-live="polite"></div>
    </section>
  `, `(${clientSource(shareClient, "u")})(${safeScriptJson({ basePath, shareUrl })});`);
}

function pageLayout(title, content, appScript) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#070b18">
<title>${title}</title>
<style>
:root{font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Noto Sans SC",sans-serif;color-scheme:light dark;--text:#111827;--muted:#626c82;--card:rgba(255,255,255,.82);--line:rgba(255,255,255,.64);--field:rgba(255,255,255,.72);--soft:rgba(255,255,255,.56);--shadow:0 28px 90px rgba(0,0,0,.24);--notice:rgba(255,255,255,.72)}
*{box-sizing:border-box}
html{min-height:100%;background:#070b18}
body{min-height:100vh;margin:0;padding:72px 20px 36px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;color:var(--text);background:linear-gradient(180deg,rgba(5,8,20,.14),rgba(4,7,17,.42));overflow-x:hidden}
html[data-theme=dark]{--text:#f4f6ff;--muted:#b3bdd3;--card:rgba(16,23,42,.78);--line:rgba(255,255,255,.16);--field:rgba(255,255,255,.08);--soft:rgba(255,255,255,.10);--shadow:0 28px 90px rgba(0,0,0,.42);--notice:rgba(16,23,42,.76)}
@media(prefers-color-scheme:dark){html:not([data-theme=light]){--text:#f4f6ff;--muted:#b3bdd3;--card:rgba(16,23,42,.78);--line:rgba(255,255,255,.16);--field:rgba(255,255,255,.08);--soft:rgba(255,255,255,.10);--shadow:0 28px 90px rgba(0,0,0,.42);--notice:rgba(16,23,42,.76)}}
#space{position:fixed;inset:0;width:100%;height:100%;z-index:-2;background:radial-gradient(ellipse at 48% 45%,#20244b 0,#11172e 44%,#050812 100%)}
body:before{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;background:radial-gradient(ellipse at 50% 40%,transparent 15%,rgba(3,5,14,.32) 100%)}
.theme-toggle{position:fixed;top:18px;right:20px;z-index:2;border:1px solid var(--line);border-radius:999px;background:var(--card);backdrop-filter:blur(16px);color:var(--text);padding:10px 15px;font:inherit;font-size:13px;cursor:pointer;box-shadow:0 8px 26px rgba(0,0,0,.12);transition:transform .2s,background .2s}
.theme-toggle:hover{transform:translateY(-2px)}
.card{width:min(100%,560px);padding:clamp(24px,5vw,42px);border:1px solid var(--line);border-radius:28px;background:var(--card);backdrop-filter:blur(24px) saturate(145%);-webkit-backdrop-filter:blur(24px) saturate(145%);box-shadow:var(--shadow);animation:card-in .65s cubic-bezier(.2,.8,.2,1) both;display:flex;flex-direction:column;gap:17px}
@keyframes card-in{from{opacity:0;transform:translateY(18px) scale(.985)}to{opacity:1;transform:translateY(0) scale(1)}}
.eyebrow{display:flex;align-items:center;gap:9px;color:var(--muted);font-size:10px;font-weight:750;letter-spacing:.18em}
.pulse{width:7px;height:7px;border-radius:50%;background:#58e5c4;box-shadow:0 0 15px #58e5c4;animation:pulse 2s infinite}
@keyframes pulse{50%{opacity:.55;box-shadow:0 0 5px #58e5c4}}
h1{margin:0;font-size:clamp(28px,6vw,38px);letter-spacing:-.045em;line-height:1.16}
.gradient-text{background:linear-gradient(100deg,#667aff,#d16bfc 52%,#ff8cbb);color:transparent;background-clip:text;-webkit-background-clip:text}
.lead{margin:-8px 0 2px;color:var(--muted);font-size:14px;line-height:1.65}
.field-label{display:flex;flex-direction:column;gap:8px;color:var(--muted);font-size:12px;font-weight:650}
.key-row{display:flex;gap:9px}
.text-input{width:100%;min-width:0;padding:13px 15px;border:1px solid var(--line);border-radius:14px;background:var(--field);color:var(--text);font:inherit;font-size:14px;outline:none;transition:border-color .2s,box-shadow .2s}
.text-input:focus{border-color:#8e83ff;box-shadow:0 0 0 3px rgba(123,111,255,.17)}
.text-input::placeholder{color:var(--muted);opacity:.72}
select.text-input{appearance:none;cursor:pointer}
.button{min-height:47px;border:0;border-radius:14px;padding:12px 16px;font:inherit;font-size:14px;font-weight:700;cursor:pointer;text-align:center;transition:transform .2s,filter .2s,box-shadow .2s;white-space:nowrap}
.button:hover{transform:translateY(-2px);filter:brightness(1.05);box-shadow:0 10px 26px rgba(48,55,120,.2)}
.button:disabled{opacity:.55;cursor:wait;transform:none}
.button-primary{color:#fff;background:linear-gradient(110deg,#596bff,#9a5ce8);box-shadow:0 9px 22px rgba(93,92,235,.25)}
.button-glass,.button-soft{color:var(--text);border:1px solid var(--line);background:var(--soft)}
.button-danger{color:#fff;background:linear-gradient(110deg,#ef5c75,#d84c73)}
.button-soft{width:100%;min-height:41px;font-size:13px}
.divider{display:flex;align-items:center;gap:12px;margin:1px 0;color:var(--muted);font-size:11px}
.divider:before,.divider:after{content:"";height:1px;flex:1;background:var(--line)}
.drop-zone{min-height:104px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;border:1px dashed rgba(139,130,255,.55);border-radius:18px;background:linear-gradient(135deg,rgba(113,116,255,.08),rgba(209,107,252,.06));cursor:pointer;transition:background .2s,border .2s,transform .2s}
.drop-zone:hover{background:rgba(130,113,255,.14);border-color:#978bff;transform:translateY(-1px)}
.drop-zone strong{font-size:13px;max-width:90%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.drop-zone span:last-child{font-size:11px;color:var(--muted)}
.upload-icon{width:29px;height:29px;display:grid;place-items:center;border-radius:10px;background:rgba(126,111,255,.16);color:#9e90ff;font-size:22px;line-height:1}
.visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.options-grid{display:grid;grid-template-columns:1fr 1fr;gap:12px}
[hidden]{display:none!important}
.check-row{display:flex;align-items:center;gap:9px;color:var(--muted);font-size:12px;cursor:pointer}
.check-row input{width:16px;height:16px;accent-color:#796cff}
.progress{min-height:18px;color:var(--muted);font-size:12px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}
.notice{width:min(100%,760px);padding:15px 19px;border:1px solid var(--line);border-radius:18px;background:var(--notice);backdrop-filter:blur(18px);color:var(--muted);font-size:11px;line-height:1.7;box-shadow:0 12px 38px rgba(0,0,0,.12);animation:card-in .8s .08s both}
.notice summary{color:var(--text);font-size:12px;font-weight:750;cursor:pointer}
.notice-body{padding-top:10px}
.notice-body p{margin:5px 0}
.notice-body ol{margin:5px 0;padding-left:20px}
.back-link{width:max-content;color:var(--muted);font-size:12px;text-decoration:none}
.back-link:hover{color:var(--text)}
.file-panel{display:flex;align-items:center;gap:15px;margin-top:3px;padding:18px;border:1px solid var(--line);border-radius:18px;background:var(--field)}
.file-symbol{width:46px;height:46px;flex:none;display:grid;place-items:center;border-radius:14px;background:linear-gradient(135deg,rgba(103,121,255,.2),rgba(210,107,252,.2));color:#9a8bff;font-size:25px}
.file-details{display:flex;flex-direction:column;gap:5px;min-width:0}
.file-details strong{font-size:14px;overflow-wrap:anywhere}
.file-details span{color:var(--muted);font-size:12px}
.expiry{margin:-5px 0 0;color:var(--muted);font-size:12px;line-height:1.6;white-space:pre-wrap}
.one-time-info{margin:-6px 0 0;color:#e9994d;font-size:12px;line-height:1.55}
.actions{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:3px}
.actions .button-primary{grid-column:1/-1}
@media(max-width:480px){body{padding:68px 14px 24px}.card{border-radius:23px}.key-row{flex-direction:column}.key-row .button{width:100%}.options-grid{grid-template-columns:1fr}.actions{grid-template-columns:1fr}.actions .button-primary{grid-column:auto}.theme-toggle{top:12px;right:14px}}
@media(prefers-reduced-motion:reduce){*,*:before,*:after{scroll-behavior:auto!important;animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}}
</style>
</head>
<body>
<canvas id="space" aria-hidden="true"></canvas>
<button id="themeToggle" class="theme-toggle" type="button" aria-label="切换主题">主题：自动</button>
${content}
${noticeHtml()}
<script>(${clientSource(nebula, "n")})();(${clientSource(themeClient, "t")})();${appScript}</script>
</body>
</html>`;
}

function noticeHtml() {
  return `<details class="notice" open>
    <summary>用户须知与风险警告</summary>
    <div class="notice-body">
      <p><strong>风险警告：</strong>部署者可随时查看并下载上传到本站点的所有文件内容。上传内容存在被部署者查看或获取的风险；请勿上传隐私、私密或敏感资料，相关风险与后果由使用者自行承担。</p>
      <p><strong>免责声明：</strong></p>
      <ol>
        <li>本项目仅供技术学习、个人自用研究，开源代码仅供参考学习。</li>
        <li>请勿使用本项目存储或传播违法违规、色情、暴力、侵权及违反公序良俗的文件与内容。</li>
        <li>请勿利用本项目绕过监管、分发违规文件或传播非法资源。</li>
        <li>使用者须遵守所在国家或地区法律法规及网络安全相关条例，一切使用行为由使用者本人负责。</li>
        <li>作者不承担因滥用或违规使用造成的法律责任、连带责任及间接损失。</li>
      </ol>
    </div>
  </details>`;
}

function rootClient(allowPermanent) {
  const $ = (id) => document.getElementById(id);
  const keyInput = $("key");
  const fileInput = $("file");
  const ttlInput = $("ttl");
  const status = $("progress");
  const passwordWrap = $("passwordWrap");
  const fileHint = $("fileHint");
  const maxFile = 25 * 1024 * 1024;
  const partSize = 10 * 1024 * 1024;

  function randomCode() {
    const groups = ["ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", "0123456789", "!@#$%^&*()-_=+[]{};:,.?"];
    const all = groups.join("");
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const chars = groups.map((group, i) => group[bytes[i] % group.length]);
    for (let i = groups.length; i < 16; i++) chars.push(all[bytes[i] % all.length]);
    for (let i = chars.length - 1; i > 0; i--) {
      const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join("");
  }

  function validKey() {
    const key = keyInput.value.trim();
    if (!key) throw new Error("请先输入或生成分享码");
    if (key === "." || key === "..") throw new Error("分享码不能为路径保留字符");
    if (encodeURIComponent(key).length > 128) throw new Error("分享码编码后最多允许128个字符");
    return key;
  }

  function post(form, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/");
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && onProgress) onProgress(event.loaded, event.total);
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.responseText);
        else reject(new Error(xhr.responseText || `上传失败 (${xhr.status})`));
      };
      xhr.onerror = () => reject(new Error("网络异常，上传未完成"));
      xhr.send(form);
    });
  }

  function baseForm(action, key) {
    const form = new FormData();
    form.append("action", action);
    form.append("key", key);
    if (ttlInput.value === "0") form.append("password", $("password").value);
    return form;
  }

  $("generate").addEventListener("click", () => { keyInput.value = randomCode(); });
  $("openSpace").addEventListener("click", () => {
    try { location.href = `/${encodeURIComponent(validKey())}/`; }
    catch (error) { status.textContent = error.message; }
  });
  fileInput.addEventListener("change", () => {
    const file = fileInput.files[0];
    $("fileName").textContent = file ? file.name : "点击选择文件";
    $("fileHint").textContent = file ? `${formatSize(file.size)} · 将按所选有效期保存` : "临时文件最大 25 MiB";
  });
  ttlInput.addEventListener("change", () => {
    if (passwordWrap) passwordWrap.hidden = ttlInput.value !== "0";
    fileHint.textContent = ttlInput.value === "0"
      ? "永久文件将分片存储，实际大小仍受 Cloudflare 平台限制"
      : "临时文件最大 25 MiB";
  });
  $("upload").addEventListener("click", async () => {
    const button = $("upload");
    const file = fileInput.files[0];
    let uploadId = "";
    let key = "";
    try {
      key = validKey();
      if (!file) throw new Error("请先选择文件");
      const ttl = Number(ttlInput.value);
      if (ttl !== 0 && file.size > maxFile) throw new Error("临时文件不能超过25MiB");
      if (ttl === 0 && (!allowPermanent || !$("password").value)) throw new Error("请输入永久模式密码");
      button.disabled = true;
      status.textContent = "正在准备上传…";

      const count = Math.max(1, Math.ceil(file.size / partSize));
      const begin = baseForm("begin", key);
      begin.append("ttl", String(ttl));
      begin.append("size", String(file.size));
      begin.append("name", file.name);
      begin.append("oneTime", String($("oneTime").checked));
      begin.append("chunks", String(count));
      uploadId = JSON.parse(await post(begin)).uploadId;
      keyInput.disabled = true;
      fileInput.disabled = true;
      ttlInput.disabled = true;
      if (passwordWrap) $("password").disabled = true;
      $("oneTime").disabled = true;

      for (let index = 0; index < count; index++) {
        const chunk = file.slice(index * partSize, Math.min(file.size, (index + 1) * partSize));
        const form = baseForm("chunk", key);
        form.append("uploadId", uploadId);
        form.append("index", String(index));
        form.append("part", chunk, "part");
        status.textContent = `正在上传分片 ${index + 1}/${count}…`;
        await post(form, (loaded) => {
          const current = Math.min(file.size, index * partSize + loaded);
          const percent = file.size ? Math.floor(current / file.size * 100) : 100;
          status.textContent = `上传中 ${percent}% · ${formatSize(current)} / ${formatSize(file.size)}`;
        });
      }

      const finish = baseForm("finish", key);
      finish.append("uploadId", uploadId);
      const result = JSON.parse(await post(finish));
      status.textContent = result.warning || "上传完成，正在打开分享空间…";
      setTimeout(() => { location.href = `/${encodeURIComponent(key)}/`; }, result.warning ? 1200 : 350);
    } catch (error) {
      if (uploadId && key) {
        const abort = baseForm("abort", key);
        abort.append("uploadId", uploadId);
        try { await post(abort); } catch (abortError) { console.error("Unable to abort upload", abortError); }
      }
      status.textContent = error.message || "上传失败";
      button.disabled = false;
      keyInput.disabled = false;
      fileInput.disabled = false;
      ttlInput.disabled = false;
      if (passwordWrap) $("password").disabled = false;
      $("oneTime").disabled = false;
    }
  });

  function formatSize(size) {
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
    return `${(size / 1024 / 1024).toFixed(2)} MiB`;
  }
}

function shareClient(config) {
  const $ = (id) => document.getElementById(id);
  const message = $("message");
  const expiry = $("expiry");

  function formatSize(size) {
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
    return `${(size / 1024 / 1024).toFixed(2)} MiB`;
  }

  function formatRemaining(seconds) {
    const parts = [];
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor(seconds % 86400 / 3600);
    const minutes = Math.floor(seconds % 3600 / 60);
    const secs = seconds % 60;
    if (days) parts.push(`${days}天`);
    if (hours) parts.push(`${hours}小时`);
    if (minutes) parts.push(`${minutes}分钟`);
    if (secs || !parts.length) parts.push(`${secs}秒`);
    return parts.join(" ");
  }

  async function load() {
    const response = await fetch(`${config.basePath}/info`);
    if (!response.ok) throw new Error("文件不存在或已过期");
    const data = await response.json();
    $("fileName").textContent = data.name || "未命名文件";
    $("fileSize").textContent = `${formatSize(data.size)}${data.oneTime ? " · 一次性下载" : ""}`;
    $("oneTimeInfo").hidden = !data.oneTime;
    if (!data.expiration) expiry.textContent = "有效期：永久";
    else {
      const tick = () => {
        const remaining = data.expiration - Math.floor(Date.now() / 1000);
        expiry.textContent = remaining > 0
          ? `剩余有效期：${formatRemaining(remaining)}\n过期时间：${new Date(data.expiration * 1000).toLocaleString("zh-CN")}`
          : "文件已过期";
      };
      tick();
      setInterval(tick, 1000);
    }
  }

  $("download").addEventListener("click", () => { location.href = `${config.basePath}/download`; });
  $("share").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(config.shareUrl);
      message.textContent = "分享链接已复制";
    } catch (error) {
      message.textContent = `复制失败，请手动复制：${config.shareUrl}`;
    }
  });
  $("delete").addEventListener("click", async () => {
    if (!confirm("确定删除此文件吗？此操作无法撤销。")) return;
    try {
      const response = await fetch(`${config.basePath}/delete`, { method: "POST" });
      if (!response.ok) throw new Error("删除失败，请稍后重试");
      location.href = "/";
    } catch (error) {
      message.textContent = "删除失败，请稍后重试";
    }
  });
  load().catch((error) => {
    message.textContent = error.message;
    $("download").disabled = true;
    $("share").disabled = true;
  });
}

function themeClient() {
  const key = "edgecache-theme";
  const media = matchMedia("(prefers-color-scheme: dark)");
  const button = document.getElementById("themeToggle");
  let mode = "auto";
  try { mode = localStorage.getItem(key) || "auto"; } catch (error) { console.warn("Theme preference is unavailable", error); }
  const choices = ["auto", "light", "dark"];
  const labels = { auto: "自动", light: "浅色", dark: "深色" };
  function apply() {
    const resolved = mode === "auto" ? (media.matches ? "dark" : "light") : mode;
    document.documentElement.dataset.theme = resolved;
    button.textContent = `主题：${labels[mode]}`;
    button.setAttribute("aria-label", `当前主题：${labels[mode]}，点击切换`);
  }
  button.addEventListener("click", () => {
    mode = choices[(choices.indexOf(mode) + 1) % choices.length];
    try { localStorage.setItem(key, mode); } catch (error) { console.warn("Theme preference could not be saved", error); }
    apply();
  });
  media.addEventListener ? media.addEventListener("change", apply) : media.addListener(apply);
  apply();
}

function nebula() {
  const canvas = document.getElementById("space");
  const gl = canvas.getContext("webgl", { alpha: false, antialias: false });
  if (!gl) return;
  const vertexSource = `
    attribute vec2 a_position;
    void main(){gl_Position=vec4(a_position,0.0,1.0);}
  `;
  const fragmentSource = `
    precision highp float;
    uniform vec2 u_resolution;
    uniform float u_time;
    vec3 rgbToHsv(vec3 c){
      vec4 k=vec4(0.0,-1.0/3.0,2.0/3.0,-1.0);
      vec4 p=mix(vec4(c.bg,k.wz),vec4(c.gb,k.xy),step(c.b,c.g));
      vec4 q=mix(vec4(p.xyw,c.r),vec4(c.r,p.yzx),step(p.x,c.r));
      float d=q.x-min(q.w,q.y);
      return vec3(abs(q.z+(q.w-q.y)/(6.0*d+1.0e-10)),d/(q.x+1.0e-10),q.x);
    }
    vec3 hsvToRgb(vec3 c){
      vec3 p=abs(fract(c.xxx+vec3(0.0,2.0/3.0,1.0/3.0))*6.0-3.0);
      return c.z*mix(vec3(1.0),clamp(p-1.0,0.0,1.0),c.y);
    }
    float hash21(vec2 p){
      p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);
    }
    float noise(vec2 p){
      vec2 i=floor(p),f=fract(p);f=f*f*(3.0-2.0*f);
      return mix(mix(hash21(i),hash21(i+vec2(1.0,0.0)),f.x),
        mix(hash21(i+vec2(0.0,1.0)),hash21(i+vec2(1.0,1.0)),f.x),f.y);
    }
    float fbm(vec2 p){
      float v=0.0,a=0.5;mat2 m=mat2(1.62,1.18,-1.18,1.62);
      for(int i=0;i<5;i++){v+=a*noise(p);p=m*p+vec2(13.7,7.3);a*=0.51;}
      return v;
    }
    float ridged(vec2 p){
      float v=0.0,a=0.58;
      for(int i=0;i<4;i++){float n=noise(p);n=1.0-abs(2.0*n-1.0);v+=n*n*a;p=mat2(1.7,1.1,-1.1,1.7)*p+19.1;a*=0.52;}
      return v;
    }
    void main(){
      vec2 uv=gl_FragCoord.xy/u_resolution.xy;
      vec2 p=(uv-0.5)*vec2(u_resolution.x/u_resolution.y,1.0);
      float t=u_time;
      p+=vec2(sin(t*0.018)*0.012,cos(t*0.014)*0.009);
      vec3 col=vec3(0.0045,0.008,0.021);
      float vignette=smoothstep(1.32,0.18,length(p*vec2(0.73,1.0)));
      col*=0.68+0.32*vignette;
      vec2 axis=normalize(vec2(0.88,0.48)),normal=vec2(-axis.y,axis.x);
      float along=dot(p,axis),across=dot(p,normal);
      vec2 q=vec2(along,across);
      float t1=fbm(q*2.05+vec2(t*0.009,-t*0.006));
      float t2=fbm(q*4.3+vec2(-t*0.006,t*0.008)+t1*1.3);
      vec2 warp=vec2((t1-0.48)*0.46+(t2-0.5)*0.17,(t2-0.48)*0.31+sin(along*1.8+t*0.018)*0.045);
      vec2 npos=q+warp;
      float broad=exp(-pow((npos.y-0.025*sin(npos.x*1.25))*2.15,2.0));
      float cloudA=fbm(npos*vec2(2.1,5.4)+vec2(2.3,8.1));
      float cloudB=fbm(npos*vec2(4.5,10.5)-vec2(8.0,3.0));
      float cloudC=ridged(npos*vec2(7.5,15.0)+vec2(-3.0,5.0));
      float wisps=smoothstep(0.32,0.76,cloudA*0.66+cloudB*0.34);
      float density=broad*(0.16+0.84*wisps)*smoothstep(0.24,0.76,cloudA*0.62+cloudC*0.30);
      float filaments=broad*smoothstep(0.48,0.83,cloudC*0.82+cloudB*0.18)*0.42;
      float innerGlow=exp(-pow((npos.y+0.015)*4.1,2.0))*(0.3+0.7*cloudA);
      float hue=smoothstep(-0.95,1.05,along+0.16*(cloudB-0.5));
      vec3 cyan=vec3(0.035,0.34,0.92),blue=vec3(0.12,0.22,0.88);
      vec3 violet=vec3(0.39,0.12,0.78),magenta=vec3(0.72,0.12,0.58),warm=vec3(1.0,0.43,0.24);
      vec3 nebColor=mix(cyan,blue,smoothstep(0.0,0.32,hue));
      nebColor=mix(nebColor,violet,smoothstep(0.18,0.62,hue));
      nebColor=mix(nebColor,magenta,smoothstep(0.52,0.88,hue));
      nebColor=mix(nebColor,warm,smoothstep(0.82,1.0,hue)*0.72);
      float pockets=smoothstep(0.22,0.70,cloudA*0.72+cloudB*0.28);
      col+=nebColor*density*(0.38+0.72*pockets);
      col+=nebColor*innerGlow*broad*0.15;
      col+=mix(vec3(0.05,0.30,0.75),vec3(0.45,0.13,0.70),hue)*filaments*0.45;
      float dustNoise=fbm(npos*vec2(3.6,9.0)+vec2(17.0,-4.0));
      float dust=smoothstep(0.47,0.79,dustNoise)*broad*smoothstep(0.15,0.8,cloudB);
      col*=1.0-dust*0.46;
      vec2 knot1=vec2(-0.36,-0.08),knot2=vec2(0.26,0.11);
      float k1=exp(-dot(p-knot1,p-knot1)/0.040)*smoothstep(0.35,0.78,cloudA);
      float k2=exp(-dot(p-knot2,p-knot2)/0.026)*smoothstep(0.35,0.76,cloudB);
      col+=vec3(0.03,0.24,0.75)*k1*0.19;
      col+=vec3(0.95,0.22,0.34)*k2*0.12;
      float haze=fbm(p*vec2(2.5,2.1)+vec2(5.0,12.0));
      col+=vec3(0.012,0.018,0.055)*haze;
      col=pow(max(col,0.0),vec3(0.91));col=min(col,vec3(1.35));
      vec3 hsv=rgbToHsv(col);hsv.x=fract(hsv.x-20.0/360.0);col=hsvToRgb(hsv);
      col=pow(max(col,0.0),vec3(exp2(-0.8)));
      gl_FragColor=vec4(clamp(col,0.0,1.0),1.0);
    }
  `;
  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.error(gl.getShaderInfoLog(shader));
      return null;
    }
    return shader;
  }
  const vertex = compile(gl.VERTEX_SHADER, vertexSource);
  const fragment = compile(gl.FRAGMENT_SHADER, fragmentSource);
  if (!vertex || !fragment) return;
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.error(gl.getProgramInfoLog(program));
    return;
  }
  gl.useProgram(program);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,1,-1,-1,1,1,1]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, "a_position");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  const resolution = gl.getUniformLocation(program, "u_resolution");
  const time = gl.getUniformLocation(program, "u_time");
  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    canvas.width = Math.round(innerWidth * dpr);
    canvas.height = Math.round(innerHeight * dpr);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(resolution, canvas.width, canvas.height);
  }
  window.addEventListener("resize", resize);
  resize();
  let lastFrame = 0;
  function frame(now) {
    requestAnimationFrame(frame);
    if (document.hidden || now - lastFrame < 33) return;
    lastFrame = now;
    gl.uniform1f(time, now * 0.001 * 3.0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  requestAnimationFrame(frame);
}
