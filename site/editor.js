(() => {
  "use strict";
  const $ = selector => document.querySelector(selector);
  const all = selector => Array.from(document.querySelectorAll(selector));
  const byId = id => document.getElementById(id);
  const form = byId("settings");
  const printDialog = byId("export");
  const pageTypes = ["wall", "counter"];
  const slots = [];
  const pictures = new Map();
  const pending = new Map();
  const density = 16; // px/mm. Preview and PDF use the exact same layer for each entry.
  const sans = '"Hiragino Sans", "Yu Gothic", "Meiryo", "Noto Sans JP", sans-serif';
  const serif = '"Hiragino Mincho ProN", "Yu Mincho", "Noto Serif JP", serif';
  const pageHeight = type => type === "wall" ? 297 : 148.5;
  let design;
  let page = "wall";
  let operation = "save";
  let busy = false;
  let qrWarning = "";

  function status(id, text, problem = false) {
    const output = byId(id);
    output.classList.toggle("problem", problem);
    output.textContent = text;
  }

  function getText(name) {
    return name === "clinic" || name === "tel" ? byId(name).value.trim() : "";
  }

  function hasData() {
    return !!(getText("clinic") || getText("tel") || pictures.size);
  }

  function enableControls() {
    byId("clear").disabled = !hasData() && !pending.size && !$(".field .problem");
    byId("save").disabled = byId("print").disabled = busy || pending.size > 0;
  }

  // Text measurements use the local Japanese font, including mixed Latin / kana names.
  function drawLines(ctx, lines, fontSize, family, weight, color, centerY) {
    ctx.font = weight + " " + fontSize + "px " + family;
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = color;
    const step = fontSize * 1.24;
    lines.forEach((line, index) => {
      const metrics = ctx.measureText(line);
      const offset = (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2;
      const y = centerY + (index - (lines.length - 1) / 2) * step + (offset || fontSize * .38);
      ctx.fillText(line, ctx.canvas.width / 2, y, ctx.canvas.width * .96);
    });
  }

  function drawValue(ctx, text, name) {
    const { width, height } = ctx.canvas;
    const family = design.font === "serif" ? serif : sans;
    const weight = design.font === "serif" ? "600" : "700";
    const maxSize = Math.min(height * .74, density * (name === "tel" ? 5.3 : 5.6));
    ctx.font = weight + " " + maxSize + "px " + family;
    const measure = s => ctx.measureText(s).width;
    const available = width * .96;
    let rows = [text];
    if (name === "clinic" && measure(text) * 3.6 * density > available * maxSize) {
      const chars = Array.from(text);
      let best = Infinity;
      for (let i = 1; i < chars.length; i++) {
        const left = chars.slice(0, i).join("").trimEnd();
        const right = chars.slice(i).join("").trimStart();
        if (!left || !right || /^[、。）」]/.test(right) || /[（「]$/.test(left)) continue;
        const penalty = /\s/.test(chars[i - 1] + chars[i]) ? .91 : 1;
        const widthNeeded = Math.max(measure(left), measure(right)) * penalty;
        if (widthNeeded < best) {
          best = widthNeeded;
          rows = [left, right];
        }
      }
    }
    const size = Math.min(maxSize, height / (rows.length * 1.32),
      maxSize * available / Math.max(1, ...rows.map(measure)));
    drawLines(ctx, rows, size, family, weight, design.ink, height / 2);
  }

  function drawPlaceholder(ctx, field) {
    const { width, height } = ctx.canvas;
    const size = (field.fs || 3.8) * density;
    if (field.name === "qr") {
      drawLines(ctx, ["QRコード"], size * 1.12, sans, "700", design.color, height * .411);
      drawLines(ctx, ["医院のLINE公式アカウントの", "QRをここに貼ります"],
        size * .82, sans, "600", design.ink, height * .58);
      return;
    }
    if (field.name === "logo" && hasData()) return;
    ctx.strokeStyle = design.color;
    ctx.globalAlpha = .5;
    ctx.lineWidth = 3;
    ctx.setLineDash([10, 7]);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(2, 2, width - 4, height - 4, 15);
    else ctx.rect(2, 2, width - 4, height - 4);
    ctx.stroke();
    ctx.globalAlpha = .81;
    drawLines(ctx, [field.desc], size, sans, "600", design.ink, height / 2);
  }

  function drawUpload(ctx, img, isQr) {
    const { width, height } = ctx.canvas;
    if (isQr) {
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, width, height);
    }
    const factor = Math.min(width / img.naturalWidth, height / img.naturalHeight) * (isQr ? .9 : 1);
    const w = Math.round(img.naturalWidth * factor);
    const h = Math.round(img.naturalHeight * factor);
    ctx.imageSmoothingEnabled = !isQr || factor < 1;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(img, Math.round((width - w) / 2), Math.round((height - h) / 2), w, h);
    if (isQr) tintCode(ctx);
  }

  // Smaller copies are quicker to read, and blurry codes often read better there. Full size is the last try.
  function decode(canvas) {
    for (const side of [620, 410, canvas.width]) {
      let source = canvas;
      if (side !== canvas.width) {
        source = document.createElement("canvas");
        source.width = source.height = side;
        source.getContext("2d", { willReadFrequently: true }).drawImage(canvas, 0, 0, side, side);
      }
      const scan = source.getContext("2d").getImageData(0, 0, source.width, source.height);
      const code = jsQR(scan.data, source.width, source.height, { inversionAttempts: "attemptBoth" });
      if (code) return code.binaryData.join();
    }
    return null;
  }

  // Gray pixels move from black-white to ink-white. Colored pixels, such as a center logo, stay as they are.
  // If the tinted code does not read back as the same data, the original colors are kept.
  function tintCode(ctx) {
    const { width, height } = ctx.canvas;
    try {
      const before = decode(ctx.canvas);
      if (!before) return;
      const original = ctx.getImageData(0, 0, width, height);
      const tinted = new ImageData(new Uint8ClampedArray(original.data), width, height);
      const px = tinted.data;
      const ink = [1, 3, 5].map(at => parseInt(design.ink.slice(at, at + 2), 16));
      for (let i = 0; i < px.length; i += 4) {
        const r = px[i], g = px[i + 1], b = px[i + 2];
        const chroma = Math.max(r, g, b) - Math.min(r, g, b);
        const amount = Math.min(1, Math.max(0, (72 - chroma) / 40));
        if (!amount) continue;
        const light = (.299 * r + .587 * g + .114 * b) / 255;
        for (let c = 0; c < 3; c++) {
          const target = ink[c] + (255 - ink[c]) * light;
          px[i + c] += (target - px[i + c]) * amount;
        }
      }
      ctx.putImageData(tinted, 0, 0);
      if (decode(ctx.canvas) !== before) ctx.putImageData(original, 0, 0);
    } catch {
      // Keep the code as drawn.
    }
  }

  function repaint(changed) {
    for (const { field, canvas } of slots) {
      const { name, desc } = field;
      if (changed && changed !== name && name !== "logo") continue;
      const ctx = canvas.getContext("2d");
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.save();
      const picture = pictures.get(name);
      const text = getText(name);
      if (picture) drawUpload(ctx, picture.img, name === "qr");
      else if (text) drawValue(ctx, text, name);
      else drawPlaceholder(ctx, field);
      ctx.restore();
      const omitted = name === "logo" && !picture && hasData();
      canvas.hidden = omitted;
      canvas.setAttribute("aria-label", text || desc + (picture ? "を配置済み" : "の差し替え欄"));
    }
    status("result", "");
    enableControls();
  }

  function chooseDesign(item) {
    if (design === item) return;
    design = item;
    for (const button of all(".design")) {
      button.setAttribute("aria-pressed", String(button.dataset.design === item.id));
    }
    for (const { canvas } of slots) canvas.remove();
    slots.length = 0;
    for (const type of pageTypes) {
      for (const art of all("#" + type + " .art")) art.src = item[type];
      const holder = type === "wall" ? byId(type) : $("#counter .patient");
      const mmHigh = pageHeight(type);
      for (const field of item.layouts[type]) {
        const { name, x, y, w, h } = field;
        const canvas = document.createElement("canvas");
        canvas.className = "slot " + name;
        canvas.setAttribute("role", "img");
        canvas.width = Math.round(w * density);
        canvas.height = Math.round(h * density);
        Object.assign(canvas.style, {
          left: x / 2.1 + "%", width: w / 2.1 + "%",
          top: y / mmHigh * 100 + "%", height: h / mmHigh * 100 + "%"
        });
        holder.append(canvas);
        slots.push({ type, field, canvas });
      }
    }
    repaint();
  }

  for (const item of designs) {
    const button = document.createElement("button");
    const thumb = document.createElement("img");
    const label = document.createElement("span");
    button.className = "design";
    button.type = "button";
    button.dataset.design = item.id;
    thumb.src = item.thumb || item.wall;
    thumb.alt = "";
    label.textContent = item.name;
    button.append(thumb, label);
    button.addEventListener("click", () => chooseDesign(item));
    byId("designs").append(button);
  }

  // Only check whether a code is readable. Its payload is never displayed or followed.
  function readableCode() {
    try {
      const canvas = slots.find(s => s.type === "counter" && s.field.name === "qr").canvas;
      return decode(canvas) !== null;
    } catch {
      return false;
    }
  }

  function removePicture(name) {
    pending.delete(name);
    const current = pictures.get(name);
    if (current) URL.revokeObjectURL(current.url);
    pictures.delete(name);
    if (name === "qr") qrWarning = "";
    const input = byId(name);
    input.value = "";
    const row = input.closest(".file-row");
    row.querySelector(".picker").classList.remove("has-file");
    row.querySelector("img")?.remove();
    row.querySelector("strong").textContent = (name === "qr" ? "QR" : "ロゴ") + "画像を選ぶ";
    row.querySelector(".remove").hidden = true;
    status(name + "-status", "");
  }

  async function readPicture(input, file) {
    if (!file) return;
    const name = input.id;
    const row = input.closest(".file-row");
    const picker = row.querySelector(".picker");
    const label = name === "qr" ? "QR" : "ロゴ";
    const task = {};
    pending.set(name, task);
    input.value = "";
    enableControls();
    status(name + "-status", "画像を読み込んでいます。");
    let url;
    try {
      if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error();
      url = URL.createObjectURL(file);
      const img = new Image();
      img.alt = "";
      img.src = url;
      await img.decode();
      if (pending.get(name) !== task) return;
      if (!img.naturalWidth || !img.naturalHeight) throw new Error();
      removePicture(name);
      pictures.set(name, { img, url });
      picker.classList.add("has-file");
      picker.prepend(img);
      row.querySelector("strong").textContent = label + "画像を変更";
      row.querySelector(".remove").hidden = false;
      repaint(name);
      if (name === "qr") {
        qrWarning = readableCode() ? "" : "QRコードを検出できませんでした。画像と読み取り結果をご確認ください。";
        status("qr-status", qrWarning || "読み取りを確認しました。スマホで追加先もご確認ください。", !!qrWarning);
      }
    } catch {
      if (pending.get(name) !== task) return;
      const keep = pictures.has(name) ? "前の画像を表示中です。" : "";
      status(name + "-status", keep + "PNG・JPEG・WebPの画像を選んでください。", true);
    } finally {
      if (url && pictures.get(name)?.url !== url) URL.revokeObjectURL(url);
      if (pending.get(name) === task) pending.delete(name);
      enableControls();
    }
  }

  for (const input of all('#settings input[type="file"]')) {
    const picker = input.closest(".picker");
    input.addEventListener("change", () => readPicture(input, input.files[0]));
    picker.addEventListener("dragover", event => {
      event.preventDefault();
      picker.classList.add("dragging");
    });
    picker.addEventListener("dragleave", event => {
      if (!picker.contains(event.relatedTarget)) picker.classList.remove("dragging");
    });
    picker.addEventListener("drop", event => {
      event.preventDefault();
      picker.classList.remove("dragging");
      readPicture(input, event.dataTransfer.files[0]);
    });
  }
  for (const button of all("[data-remove]")) {
    button.addEventListener("click", () => {
      removePicture(button.dataset.remove);
      repaint(button.dataset.remove);
      byId(button.dataset.remove).focus();
    });
  }
  form.addEventListener("submit", event => event.preventDefault());
  for (const name of ["clinic", "tel"]) {
    byId(name).addEventListener("input", () => repaint(name));
  }
  byId("clear").addEventListener("click", () => byId("erase").showModal());
  byId("erase-all").addEventListener("click", () => {
    form.reset();
    removePicture("qr");
    removePicture("logo");
    repaint();
    byId("erase").close();
    byId("clinic").focus();
  });

  // Only the screen preview rotates the staff side. Both print paths use the flat A4.
  function updateCaption() {
    const folded = byId("counter").classList.contains("folded");
    byId("size").textContent = page === "wall" ? "A4 縦・片面" :
      folded ? "A4 二つ折り・上が患者さん側" : "A4 縦・中央で山折り";
    byId("orientation").hidden = page === "wall";
    byId("orientation").textContent = folded ? "印刷の向きを見る" : "両面を上向きで見る";
  }

  function resetScroll() {
    byId("paper-area").scrollTop = 0;
    byId("paper-area").scrollLeft = 0;
  }

  function showPage(type) {
    page = type;
    for (const button of all("[data-type]")) {
      const selected = button.dataset.type === type;
      button.setAttribute("aria-pressed", String(selected));
      byId(button.dataset.type).hidden = !selected;
    }
    byId("fold-note").hidden = type === "wall";
    updateCaption();
    resetScroll();
  }

  for (const button of all("[data-type]")) {
    button.addEventListener("click", () => showPage(button.dataset.type));
  }
  byId("orientation").addEventListener("click", () => {
    byId("counter").classList.toggle("folded");
    updateCaption();
    resetScroll();
  });
  byId("zoom").addEventListener("click", event => {
    const expanded = byId("paper-area").classList.toggle("enlarged");
    const button = event.currentTarget;
    button.setAttribute("aria-pressed", String(expanded));
    button.title = expanded ? "全体を表示" : "大きく表示";
    button.setAttribute("aria-label", button.title);
    resetScroll();
  });

  const jump = byId("jump");
  const preview = $(".preview");
  const backdrop = byId("backdrop");
  const surfaceMenu = byId("surface-menu");
  const custom = byId("surface-custom");
  function showSurfaces(open) {
    surfaceMenu.hidden = !open;
    backdrop.setAttribute("aria-expanded", String(open));
  }
  function setSurface(hex, chosen) {
    preview.style.setProperty("--surface", hex);
    preview.classList.toggle("material", hex !== "#edf4f0");
    const channels = [1,3,5].map(pos => parseInt(hex.slice(pos,pos+2), 16) / 255);
    const light = channels.map(c => c < .04045 ? c/12.92 : ((c+.055)/1.055)**2.4);
    const dark = .2126*light[0]+.7152*light[1]+.0722*light[2] < .18;
    preview.classList.toggle("dark",dark);
    for (const dot of all("[data-color]")) dot.setAttribute("aria-pressed",String(dot===chosen));
    custom.closest("label").classList.toggle("chosen",!chosen);
  }
  backdrop.addEventListener("click", () => showSurfaces(surfaceMenu.hidden));
  for (const dot of all("[data-color]")) {
    dot.style.setProperty("--paint",dot.dataset.color);
    dot.addEventListener("click", () => {
      setSurface(dot.dataset.color,dot);
      showSurfaces(false);
      backdrop.focus();
    });
  }
  custom.addEventListener("input", () => setSurface(custom.value, null));
  custom.addEventListener("change", () => showSurfaces(false));
  document.addEventListener("click", e => {
    if (!e.target.closest(".surround")) showSurfaces(false);
  });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && !surfaceMenu.hidden) {
      showSurfaces(false);
      backdrop.focus();
    }
  });
  $(".surround").addEventListener("focusout", e => {
    if (e.relatedTarget && !e.relatedTarget.closest(".surround")) showSurfaces(false);
  });
  function updateJump() {
    jump.textContent = window.scrollY > 60 && preview.getBoundingClientRect().top < innerHeight * .58 ? "編集へ" : "見本へ";
  }
  jump.addEventListener("click", () => {
    if (jump.textContent === "編集へ") window.scrollTo(0, 0);
    else preview.scrollIntoView({ block: "start" });
  });
  window.addEventListener("scroll", updateJump, { passive: true });
  window.addEventListener("resize", updateJump);

  for (const button of all(".close, .cancel")) {
    button.addEventListener("click", () => button.closest("dialog").close());
  }
  function showGuide(qrOnly) {
    byId("guide-start").hidden = byId("guide-end").hidden = qrOnly;
    byId("guide-title").textContent = qrOnly ? "QRコードの入手方法" : "ポスターの作り方";
    byId("guide").showModal();
    byId("guide").scrollTop = 0;
  }
  byId("help").addEventListener("click", () => showGuide(false));
  byId("qr-help").addEventListener("click", () => showGuide(true));

  function scope() {
    return $('input[name="scope"]:checked').value;
  }

  function describeExport() {
    const missing = [];
    if (!getText("clinic")) missing.push("医院名");
    if (scope() !== "counter" && !getText("tel")) missing.push("電話番号");
    if (!pictures.has("qr")) missing.push("QRコード");
    const tips = [];
    if (missing.length) tips.push(missing.join("・") + "は差し替え欄のまま出力されます。");
    if (pictures.has("qr")) tips.push(qrWarning || "掲示前にスマホでQRコードを読み取り、追加先の医院を確認してください。");
    if (operation === "print") tips.push("A4縦・片面・100%に設定し、余白とヘッダー・フッターはなしにしてください。");
    if (scope() !== "wall") tips.push("受付カウンター用は二つ折りにして立てる紙です。上半分は逆さに出ますが、折ると両面が正しく読めます。");
    byId("export-message").textContent = tips.join(" ");
  }

  function openExport(method) {
    operation = method;
    byId("export-title").textContent = method === "save" ? "PDFにする用紙" : "印刷する用紙";
    byId("confirm").textContent = method === "save" ? "PDFを保存" : "印刷へ進む";
    status("export-error", "");
    describeExport();
    printDialog.showModal();
  }
  for (const input of all('input[name="scope"]')) input.addEventListener("change", describeExport);
  for (const method of ["save", "print"]) byId(method).addEventListener("click", () => openExport(method));

  async function savePDF(selected) {
    const doc = await PDFLib.PDFDocument.load(design.pdf);
    const pages = doc.getPages();
    const pt = 72 / 25.4;
    for (const { type, field, canvas } of slots) {
      if (canvas.hidden || (selected !== "all" && type !== selected)) continue;
      const layer = await doc.embedPng(canvas.toDataURL("image/png"));
      const target = pages[pageTypes.indexOf(type)];
      const { x, y, w, h } = field;
      target.drawImage(layer, {
        x: x * pt, y: (pageHeight(type) - y - h) * pt, width: w * pt, height: h * pt
      });
    }
    if (selected !== "all") doc.removePage(selected === "wall" ? 1 : 0);
    const title = { wall: "壁貼り用", counter: "受付カウンター用", all: "壁貼り用・受付用" }[selected];
    const fileName = "院内ポスター_" + design.name + "_" + title;
    doc.setTitle(fileName);
    const bytes = await doc.save();
    const link = document.createElement("a");
    const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
    link.href = url;
    link.download = fileName + ".pdf";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function directPrint(selected) {
    const selector = selected === "all" ? ".sheet .art" : "#" + selected + " .art";
    await Promise.all(all(selector).map(img => img.decode()));
    printDialog.close();
    document.body.dataset.print = selected;
    window.print();
  }

  window.addEventListener("afterprint", () => { delete document.body.dataset.print; });
  printDialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
  byId("confirm").addEventListener("click", async () => {
    if (busy || pending.size) return;
    busy = true;
    enableControls();
    const selected = scope();
    const label = byId("confirm").textContent;
    byId("confirm").textContent = "準備中…";
    for (const el of all("#export button, #export input")) el.disabled = true;
    status("export-error", "");
    try {
      if (operation === "save") {
        await savePDF(selected);
        printDialog.close();
        status("result", "PDFを作成しました。");
      } else {
        await directPrint(selected);
      }
    } catch {
      delete document.body.dataset.print;
      if (!printDialog.open) printDialog.showModal();
      status("export-error", operation === "save"
        ? "PDFを作成できませんでした。印刷画面の「PDFに保存」もお試しください。"
        : "印刷を開始できませんでした。PDFを保存して印刷してください。", true);
    } finally {
      for (const el of all("#export button, #export input")) el.disabled = false;
      byId("confirm").textContent = label;
      busy = false;
      enableControls();
    }
  });

  // Optional local links can open a specific template, without putting form data in the URL.
  function useInitialView() {
    const parameters = new URLSearchParams(location.hash.slice(1));
    chooseDesign(designs.find(item => item.id === parameters.get("design")) || designs[0]);
    showPage(parameters.get("view") === "counter" || parameters.has("counter") ? "counter" : "wall");
    updateJump();
  }
  window.addEventListener("hashchange", useInitialView);
  useInitialView();
})();
