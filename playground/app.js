/* ==========================================================================
   《分布式算法演进录》手绘交互游乐场 · Core App (Zero-CDN Pure ES6 + Sketch SVG)
   17 Interactive Modules:
     01. 拜占庭将军故事 → 为什么需要 Raft (DIST-17/06)
     02. Lamport 标量时钟 vs 向量时钟 (DIST-01)
     03. CAP / PACELC 三角：分区下必塌一个 (DIST-03)
     04. Dynamo NWR 与 Sloppy Quorum 滑块 (DIST-10)
     05. Paxos 两阶段、决斗与活锁 (DIST-04)
     06. Gossip 谣言传播 + SWIM 故障检测 (DIST-15)
     07. CRDT 无冲突合并：G-Counter / OR-Set (DIST-11)
     08. Chandy-Lamport 全局快照：Marker 切割 (DIST-16)
     09. Raft Figure 8 幽灵覆盖 (DIST-06)
     10. Pre-Vote 孤岛选主风暴 (DIST-06)
     11. Redlock + GC 停顿与 Fencing Token (DIST-14)
     12. 2PC 协调者阻塞 vs 3PC 分区脑裂 (DIST-12)
     13. 一致性哈希、虚拟节点与 Jump Hash (DIST-09)
     14. S3 原生 CAS 无盘共识 vs Multi-Raft 账本实验室 (DIST-20)
     15. Mini-DST 浏览器混沌猎雷台 + Python 实测轨迹回放 (DIST-06/07/18)
     16. TLA+ 工业魔改反例播放器 · 真实 OpenJDK TLC 轨迹 (DIST-07/13/18)
     17. 演进长河时间剧场（1978-2026 里程碑可跳实验导航）
   ========================================================================== */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);

  /* -- Deterministic Sketch Helpers (Stable per-shape seed, zero flicker) -- */

  function hashSeed(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h || 1;
  }

  function mkRng(seed) {
    let a = (typeof seed === "string" ? hashSeed(seed) : seed) >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function f1(n) {
    return Math.round(n * 10) / 10;
  }

  function toneVar(tone, part) {
    const t = tone || "slate";
    return `var(--${t}-${part})`;
  }

  function sketchLine(x1, y1, x2, y2, opts) {
    const o = opts || {};
    const rng = mkRng(o.seed || `L:${x1}:${y1}:${x2}:${y2}`);
    const j = o.jitter != null ? o.jitter : 1.4;
    const stroke = o.stroke || "var(--ink)";
    const sw = o.width || 2;
    const dash = o.dashed ? ` stroke-dasharray="${o.dashed === true ? "6 5" : o.dashed}"` : "";
    const j1 = (rng() - 0.5) * j;
    const j2 = (rng() - 0.5) * j;
    const j3 = (rng() - 0.5) * j;
    const j4 = (rng() - 0.5) * j;
    const mx = (x1 + x2) / 2 + (rng() - 0.5) * j * 2.2;
    const my = (y1 + y2) / 2 + (rng() - 0.5) * j * 2.2;
    const p1 = `M ${f1(x1 + j1)} ${f1(y1 + j2)} Q ${f1(mx)} ${f1(my)} ${f1(x2 + j3)} ${f1(y2 + j4)}`;
    let out = `<path d="${p1}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round"${dash}/>`;
    if (!o.single && !o.dashed) {
      const j5 = (rng() - 0.5) * j;
      const j6 = (rng() - 0.5) * j;
      const j7 = (rng() - 0.5) * j;
      const j8 = (rng() - 0.5) * j;
      const mx2 = (x1 + x2) / 2 + (rng() - 0.5) * j * 2.4;
      const my2 = (y1 + y2) / 2 + (rng() - 0.5) * j * 2.4;
      const p2 = `M ${f1(x1 + j5)} ${f1(y1 + j6)} Q ${f1(mx2)} ${f1(my2)} ${f1(x2 + j7)} ${f1(y2 + j8)}`;
      out += `<path d="${p2}" fill="none" stroke="${stroke}" stroke-width="${f1(sw * 0.65)}" stroke-opacity="0.45" stroke-linecap="round"/>`;
    }
    return out;
  }

  function sketchArrow(x1, y1, x2, y2, opts) {
    const o = opts || {};
    const stroke = o.stroke || "var(--ink)";
    const sw = o.width || 2;
    const head = o.head || 9;
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const ex = x2 - Math.cos(ang) * 3;
    const ey = y2 - Math.sin(ang) * 3;
    const h1x = x2 - Math.cos(ang - 0.45) * head;
    const h1y = y2 - Math.sin(ang - 0.45) * head;
    const h2x = x2 - Math.cos(ang + 0.45) * head;
    const h2y = y2 - Math.sin(ang + 0.45) * head;
    return (
      sketchLine(x1, y1, ex, ey, o) +
      `<path d="M ${f1(h1x)} ${f1(h1y)} L ${f1(x2)} ${f1(y2)} L ${f1(h2x)} ${f1(h2y)}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`
    );
  }

  function sketchRect(x, y, w, h, opts) {
    const o = opts || {};
    const rng = mkRng(o.seed || `R:${x}:${y}:${w}:${h}`);
    const j = o.jitter != null ? o.jitter : 1.3;
    const fill = o.fill || "var(--paper-card)";
    const stroke = o.stroke || "var(--ink)";
    const sw = o.width || 2;
    const rx = o.rx != null ? o.rx : 8;
    const dash = o.dashed ? ` stroke-dasharray="${o.dashed === true ? "6 4" : o.dashed}"` : "";
    const cls = o.cls ? ` class="${o.cls}"` : "";
    const data = o.data || "";
    const ja1 = (rng() - 0.5) * j;
    const jb1 = (rng() - 0.5) * j;
    const ja2 = (rng() - 0.5) * j;
    const jb2 = (rng() - 0.5) * j;
    const ja3 = (rng() - 0.5) * j;
    const jb3 = (rng() - 0.5) * j;
    const ja4 = (rng() - 0.5) * j;
    const jb4 = (rng() - 0.5) * j;
    let out = `<g${cls}${data}>`;
    if (o.shadow) {
      out += `<rect x="${f1(x + 3.5)}" y="${f1(y + 3.5)}" width="${f1(w)}" height="${f1(h)}" rx="${rx}" fill="var(--shadow-ink)"/>`;
    }
    const p1 = `M ${f1(x + ja1 + rx * 0.4)} ${f1(y + jb1)} L ${f1(x + w - ja2 - rx * 0.4)} ${f1(y + jb2)} Q ${f1(x + w - ja2)} ${f1(y + jb2)} ${f1(x + w - ja2)} ${f1(y + jb2 + rx)} L ${f1(x + w - ja3)} ${f1(y + h - jb3 - rx * 0.4)} Q ${f1(x + w - ja3)} ${f1(y + h - jb3)} ${f1(x + w - ja3 - rx)} ${f1(y + h - jb3)} L ${f1(x + ja4 + rx * 0.4)} ${f1(y + h - jb4)} Q ${f1(x + ja4)} ${f1(y + h - jb4)} ${f1(x + ja4)} ${f1(y + h - jb4 - rx)} L ${f1(x + ja1)} ${f1(y + jb1 + rx * 0.4)} Q ${f1(x + ja1)} ${f1(y + jb1)} ${f1(x + ja1 + rx * 0.4)} ${f1(y + jb1)} Z`;
    out += `<path d="${p1}" fill="${fill}" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"${dash}/>`;
    if (!o.dashed) {
      const ddx1 = (rng() - 0.5) * j;
      const ddy1 = (rng() - 0.5) * j;
      const ddx2 = (rng() - 0.5) * j;
      const ddy2 = (rng() - 0.5) * j;
      out += `<rect x="${f1(x + ddx1 + 0.8)}" y="${f1(y + ddy1 + 0.8)}" width="${f1(w + ddx2 - 1.6)}" height="${f1(h + ddy2 - 1.6)}" rx="${rx}" fill="none" stroke="${stroke}" stroke-width="${f1(sw * 0.5)}" stroke-opacity="0.35"/>`;
    }
    out += `</g>`;
    return out;
  }

  function sketchCircle(cx, cy, r, opts) {
    const o = opts || {};
    const rng = mkRng(o.seed || `C:${cx}:${cy}:${r}`);
    const fill = o.fill || "var(--paper-card)";
    const stroke = o.stroke || "var(--ink)";
    const sw = o.width || 2.2;
    const dash = o.dashed ? ` stroke-dasharray="${o.dashed === true ? "5 4" : o.dashed}"` : "";
    const cls = o.cls ? ` class="${o.cls}"` : "";
    const data = o.data || "";
    const ox = (rng() - 0.5) * 1.6;
    const oy = (rng() - 0.5) * 1.6;
    const s1 = (rng() - 0.5) * 1.2;
    const s2 = (rng() - 0.5) * 1.2;
    const s3 = (rng() - 0.5) * 1.2;
    const p1 = `M ${f1(cx - r + s1)} ${f1(cy)} A ${f1(r + s2)} ${f1(r - s2 / 2)} ${f1(40 + s3 * 18)} 1 1 ${f1(cx - r / 2 + s3)} ${f1(cy - r + s1)} A ${f1(r + s1 / 2)} ${f1(r - s3 / 2)} ${f1(80 - s2 * 14)} 1 1 ${f1(cx - r + s1)} ${f1(cy)}`;
    let out = `<g${cls}${data}>`;
    if (o.shadow) {
      out += `<circle cx="${f1(cx + 3)}" cy="${f1(cy + 3.5)}" r="${f1(r)}" fill="var(--shadow-ink)"/>`;
    }
    out += `<circle cx="${f1(cx)}" cy="${f1(cy)}" r="${f1(r)}" fill="${fill}" stroke="none"/>`;
    out += `<path d="${p1}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round"${dash}/>`;
    if (!o.dashed) {
      const rx2 = r + (rng() - 0.3) * 1.3;
      const ry2 = r + (rng() - 0.7) * 1.3;
      out += `<ellipse cx="${f1(cx + ox * 0.9)}" cy="${f1(cy + oy * 0.9)}" rx="${f1(rx2)}" ry="${f1(ry2)}" fill="none" stroke="${stroke}" stroke-width="${f1(sw * 0.45)}" stroke-opacity="0.38"/>`;
    }
    out += `</g>`;
    return out;
  }

  function svgText(x, y, text, opts) {
    const o = opts || {};
    const anchor = o.anchor || "middle";
    const size = o.size || 13;
    const weight = o.weight || 600;
    const fill = o.fill || "var(--ink)";
    const fam =
      o.mono ? "var(--font-mono)" : o.hand ? "var(--font-hand)" : "var(--font-ui)";
    return `<text x="${f1(x)}" y="${f1(y)}" text-anchor="${anchor}" font-family="${fam}" font-size="${size}" font-weight="${weight}" fill="${fill}">${esc(text)}</text>`;
  }

  function measureApprox(text, size, mono) {
    const s = String(text || "");
    let px = 0;
    for (const ch of s) {
      px += /[\x00-\x7f]/.test(ch) ? (mono ? 0.62 : 0.56) : 1.02;
    }
    return px * size;
  }

  function sketchZigzag(x1, y1, x2, y2, opts) {
    const o = opts || {};
    const stroke = o.stroke || "var(--red-stroke)";
    const sw = o.width || 2.4;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const ang = Math.atan2(dy, dx);
    const cx = dy * 0.7071;
    const cy = -dx * 0.7071;
    const pts = [
      `${f1(x1)},${f1(y1)}`,
      `${f1(x1 + dx * 0.26 - cx * 10)},${f1(y1 + dy * 0.26 - cy * 10)}`,
      `${f1(x1 + dx * 0.34 + cx * 10)},${f1(y1 + dy * 0.34 + cy * 10)}`,
      `${f1(x1 + dx * 0.5 - cx * 11)},${f1(y1 + dy * 0.5 - cy * 11)}`,
      `${f1(x1 + dx * 0.66 + cx * 12)},${f1(y1 + dy * 0.66 + cy * 12)}`,
      `${f1(x1 + dx * 0.76 - cx * 9)},${f1(y1 + dy * 0.76 - cy * 9)}`,
      `${f1(x2)},${f1(y2)}`,
    ];
    const hl = 10;
    const head = `M ${f1(x2 - Math.cos(ang - 0.5) * hl)} ${f1(y2 - Math.sin(ang - 0.5) * hl)} L ${f1(x2)} ${f1(y2)} L ${f1(x2 - Math.cos(ang + 0.5) * hl)} ${f1(y2 - Math.sin(ang + 0.5) * hl)}`;
    return (
      `<polyline points="${pts.join(" ")}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round" stroke-linecap="round"/>` +
      `<path d="${head}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round"/>`
    );
  }

  function sketchSpeechBubble(x, y, w, text, opts) {
    const o = opts || {};
    const tone = o.tone || "amber";
    const rng = mkRng(o.seed || `bub:${x}:${text}`);
    const j1 = (rng() - 0.5) * 1.2;
    const maxChars = Math.max(4, Math.floor((w - 26) / 12.5));
    const lines = [];
    let cur = String(text);
    while (cur.length > maxChars && lines.length < 3) {
      let cut = cur.slice(0, maxChars);
      const lp = Math.max(cut.lastIndexOf("，"), cut.lastIndexOf("、"), cut.lastIndexOf(" "), cut.lastIndexOf("。"));
      if (lp > maxChars * 0.4) cut = cut.slice(0, lp + 1);
      lines.push(cut);
      cur = cur.slice(cut.length);
    }
    lines.push(cur);
    const lineH = 17.5;
    const h = lines.length * lineH + 26;
    const outRect = `<rect x="${f1(x)}" y="${f1(y)}" width="${f1(w)}" height="${f1(h)}" rx="${o.rx || 8}" fill="${toneVar(tone, "fill")}" stroke="${toneVar(tone, "stroke")}" stroke-width="2"/>`;
    const tailX = Math.max(x + 24, Math.min(x + w - 24, o.tailX || x + w * 0.5));
    const tailY = o.tailY != null ? o.tailY : y - 1;
    let tail = "";
    if (Math.abs(tailY - y) > 3) {
      tail = `<path d="M ${f1(tailX - 7)} ${f1(y + 3)} Q ${f1(tailX + 2)} ${f1(y + 3)} ${f1(tailX + j1)} ${f1(tailY)} L ${f1(tailX + 8)} ${f1(y + 4)} Z" fill="${toneVar(tone, "fill")}" stroke="${toneVar(tone, "stroke")}" stroke-width="1.8" stroke-linejoin="round"/>`;
    }
    let txt = "";
    lines.forEach((ln, i) => {
      txt += svgText(x + 15 + j1, y + 20 + i * lineH, ln, { anchor: "start", size: o.size || 12, weight: 650, fill: toneVar(tone, "text") });
    });
    return `<g>${outRect}${tail}${txt}</g>`;
  }

  function formatTs(sec) {
    const s = Math.round(sec * 10) / 10;
    return s % 1 === 0 ? `${s}s` : `${parseFloat(s.toFixed(2))}s`;
  }

  function wrapSvg(vbW, vbH, inner) {
    return `<div class="svg-stage-wrap"><svg viewBox="0 0 ${vbW} ${vbH}" width="100%" role="img">${inner}</svg></div>`;
  }

  /* -- Achievement Badges (immersive per-tab challenges, localStorage) ---- */

  const BADGES = {
    byz_flip: { icon: "🏰", name: "搅乱军心", desc: "在拜占庭沙盘把忠诚将军骗到无法一致（N 不足 3f+1）" },
    lamport_concur: { icon: "⏱", name: "并发侦探", desc: "用向量时钟发现了一个 Lamport 标量看不出的并发事件" },
    cap_break: { icon: "⚡", name: "三角必塌", desc: "在分区下同时勾住 C 和 A，亲眼看到必塌一个" },
    nwr_stale: { icon: "📖", name: "读到旧值", desc: "把 Dynamo 调到 W+R≤N，让读副本完全错过最新写" },
    paxos_livelock: { icon: "⚔", name: "决斗活锁", desc: "在 Paxos 决斗场景看到两个提议者谁也定不下来" },
    gossip_full: { icon: "🦠", name: "全域感染", desc: "用 Gossip 把一条消息传遍整个集群" },
    swim_judge: { icon: "🩺", name: "生死判官", desc: "用 SWIM + Phi 怀疑度判定一个节点已死" },
    crdt_converge: { icon: "🤝", name: "殊途同归", desc: "把两个离线副本合并成同一个收敛结果" },
    snap_cut: { icon: "✂", name: "一致切面", desc: "用 Chandy-Lamport Marker 切出一个全局一致快照" },
    fig8_ghost: { icon: "👻", name: "幽灵覆盖", desc: "在 Raft Fig.8 朴素模式下覆写了一条已提交日志" },
    split_brain: { icon: "🧠", name: "脑裂现场", desc: "在 3PC 分区场景看到两侧各自提交形成脑裂" },
    tlc_slayer: { icon: "🐛", name: "猎雷手", desc: "在 Mini-DST 或 TLA+ 反例里抓到一个 Safety 违例" },
  };
  const BADGE_KEY = "dist-pg-badges-v1";

  function loadBadges() {
    try {
      return new Set(JSON.parse(localStorage.getItem(BADGE_KEY) || "[]"));
    } catch (_e) {
      return new Set();
    }
  }
  function saveBadges(set) {
    try {
      localStorage.setItem(BADGE_KEY, JSON.stringify([...set]));
    } catch (_e) { /* ignore */ }
  }
  function badgeCount() {
    return loadBadges().size;
  }
  function awardBadge(id) {
    if (!BADGES[id]) return;
    const set = loadBadges();
    if (set.has(id)) return;
    set.add(id);
    saveBadges(set);
    const b = BADGES[id];
    showBadgeToast(b);
    updateBadgeChip();
  }
  function showBadgeToast(b) {
    let host = $("badge-toast-host");
    if (!host) {
      host = document.createElement("div");
      host.id = "badge-toast-host";
      document.body.appendChild(host);
    }
    const el = document.createElement("div");
    el.className = "badge-toast badge-pop";
    el.innerHTML = `<div class="badge-toast-icon">${b.icon}</div><div class="badge-toast-body"><div class="badge-toast-title">解锁徽章 · ${esc(b.name)}</div><div class="badge-toast-desc">${esc(b.desc)}</div></div>`;
    host.appendChild(el);
    setTimeout(() => el.classList.add("badge-out"), 3400);
    setTimeout(() => el.remove(), 3900);
  }
  function updateBadgeChip() {
    const chip = $("badge-count-chip");
    if (chip) chip.textContent = `徽章 ${badgeCount()}/${Object.keys(BADGES).length}`;
  }

  function renderStatusCard(statusKind, title, badge, metrics) {
    const cells = (metrics || [])
      .map(
        (m) =>
          `<div class="metric-box"><div class="metric-label">${esc(m.label)}</div><div class="metric-val ${m.cls || ""}">${esc(m.val)}</div></div>`
      )      .join("");
    return `
      <div class="panel-heading"><span>实时不变量仪表盘</span></div>
      <div class="status-stamp ${statusKind}">
        <span>${esc(title)}</span>
        <span class="stamp-badge">${esc(badge)}</span>
      </div>
      <div class="metrics-grid">${cells}</div>
    `;
  }

  function renderExplainer(title, htmlBody, chapterHref, chapterLabel) {
    return `
      <h3 class="sticky-title">${esc(title)}</h3>
      <div class="sticky-body">${htmlBody}</div>
      <div class="chapter-link-row">
        <span style="font-size:11.5px;color:var(--ink-muted);">对照原书深入推导</span>
        <a class="chapter-link" href="${chapterHref}">${esc(chapterLabel)} →</a>
      </div>
    `;
  }

  /* -- Global App State ---------------------------------------------------- */

  const appState = {
    tab: 0,
    playing: false,
    timer: null,
    speedMs: 1000,
    traces: null,
    tracesLoaded: false,
    tracesError: false,
  };

  function stopPlayback() {
    appState.playing = false;
    if (appState.timer) {
      clearInterval(appState.timer);
      appState.timer = null;
    }
    const btn = $("btn-play");
    if (btn) btn.textContent = "播放";
  }

  function setPlaybackUI(stepIdx, totalSteps, enabled) {
    const bar = $("playback-bar");
    if (!bar) return;
    bar.classList.toggle("hidden", !enabled);
    if (!enabled) return;
    const maxIdx = Math.max(0, totalSteps - 1);
    const slider = $("timeline-slider");
    slider.min = "0";
    slider.max = String(maxIdx);
    slider.value = String(Math.min(stepIdx, maxIdx));
    $("timeline-counter").textContent = `${Math.min(stepIdx + 1, totalSteps)} / ${totalSteps}`;
  }

  function setCaption(text, isAlert) {
    const el = $("stage-caption");
    if (!text) {
      el.classList.add("hidden");
      el.classList.remove("alert");
      el.textContent = "";
      return;
    }
    el.classList.remove("hidden");
    el.classList.toggle("alert", !!isAlert);
    el.textContent = text;
  }

  /* ========================================================================
     TAB 0: 演进长河（历史时间剧场）——把全书主线串成可拖时间河
     ======================================================================== */

  const tabTimeline = {
    milestones: [
      { year: 1978, name: "Lamport 时钟", desc: "偏序与因果", tab: 1, tone: "teal" },
      { year: 1982, name: "拜占庭将军", desc: "会撒谎的节点 3f+1", tab: 0, tone: "amber" },
      { year: 1985, name: "Chandy-Lamport", desc: "全局快照", tab: 7, tone: "blue" },
      { year: 1989, name: "Paxos", desc: "两阶段共识", tab: 4, tone: "purple" },
      { year: 2000, name: "CAP 猜想", desc: "分区下必塌一个", tab: 2, tone: "red" },
      { year: 2007, name: "Dynamo", desc: "NWR 无主复制", tab: 3, tone: "green" },
      { year: 2008, name: "Gossip/SWIM", desc: "流行病花名册", tab: 5, tone: "red" },
      { year: 2011, name: "CRDT", desc: "无冲突收敛", tab: 6, tone: "purple" },
      { year: 2014, name: "Raft", desc: "可理解性革命", tab: 8, tone: "blue" },
      { year: 2016, name: "Redlock 论战", desc: "分布式锁与 Fencing", tab: 10, tone: "purple" },
      { year: 2023, name: "Zero-Disk/S3 CAS", desc: "对象存储原生共识", tab: 13, tone: "slate" },
      { year: 2026, name: "TLA+/Mini-DST 验钞", desc: "反例驱动", tab: 15, tone: "blue" },
    ],
    sel: 8,

    render() {
      const W = 780, H = 470;
      const m = this.milestones[this.sel];
      let svg = "";
      // timeline axis
      const x0 = 60, x1 = W - 40, y0 = 150;
      svg += sketchLine(x0, y0, x1, y0, { seed: "tl-axis", stroke: "var(--ink)", width: 2.4, single: true });
      svg += sketchArrow(x1 - 30, y0, x1, y0, { seed: "tl-axis-arrow", stroke: "var(--ink)", width: 2, single: true });

      const yrMin = this.milestones[0].year, yrMax = this.milestones[this.milestones.length - 1].year;
      const toX = (yr) => x0 + ((yr - yrMin) / (yrMax - yrMin)) * (x1 - x0);

      this.milestones.forEach((mi, i) => {
        const x = toX(mi.year);
        const up = i % 2 === 0;
        const y = up ? y0 - 46 : y0 + 46;
        const active = i === this.sel;
        svg += sketchLine(x, y0, x, y + (up ? 12 : -12), { seed: `tl-tick-${i}`, stroke: active ? toneVar(mi.tone, "stroke") : "var(--paper-border)", width: active ? 2.6 : 1.6 });
        svg += sketchCircle(x, y, active ? 15 : 11, {
          seed: `tl-m-${i}`,
          fill: active ? toneVar(mi.tone, "fill") : "var(--paper-card)",
          stroke: toneVar(mi.tone, "stroke"),
          width: active ? 2.8 : 2,
          shadow: active,
        });
        svg += `<g class="tl-hit" data-tl="${i}" style="cursor:pointer"><circle cx="${x}" cy="${y}" r="20" fill="transparent"/></g>`;
        svg += svgText(x, y + 3.5, String(mi.year).slice(2), { size: 9, mono: true, weight: 800, fill: active ? toneVar(mi.tone, "text") : "var(--ink-muted)" });
        svg += svgText(x, y + (up ? -22 : 24), mi.name, { size: 10.5, weight: 700, fill: active ? toneVar(mi.tone, "text") : "var(--ink-muted)" });
        svg += svgText(x, y0 + (up ? 22 : -22), String(mi.year), { size: 9.5, mono: true, fill: "var(--ink-muted)" });
      });

      // detail card for selected
      svg += sketchRect(90, 250, W - 180, 150, { seed: "tl-card", fill: toneVar(m.tone, "fill"), stroke: toneVar(m.tone, "stroke"), width: 2.4, shadow: true });
      svg += svgText(W / 2, 292, `${m.year} · ${m.name}`, { size: 20, hand: true, weight: 800, fill: toneVar(m.tone, "text") });
      svg += svgText(W / 2, 326, m.desc, { size: 13, fill: "var(--ink-muted)" });
      svg += svgText(W / 2, 360, "点击下方按钮跳到对应的可交互实验", { size: 11.5, mono: true, fill: toneVar(m.tone, "stroke") });

      svg += `<g><rect x="${W / 2 - 200}" y="${H - 42}" width="400" height="30" rx="8" fill="var(--paper-card)" stroke="${toneVar(m.tone, "stroke")}" stroke-width="2"/>`;
      svg += svgText(W / 2, H - 22, "1978–2026：点任一里程碑，跳到对应的可交互实验", { size: 12, weight: 700, fill: "var(--ink)" });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(`从 1978 年 Lamport 给「时间」下定义，到 2026 年用 TLA+ 和确定性仿真给工业魔改验钞——点任意里程碑，跳到那年对应的可玩实验。当前选中 ${m.year} ${m.name}。`, false);
      setPlaybackUI(0, 0, false);
      $("stage-title").textContent = "《分布式算法演进录》时间剧场";
      $("stage-subtitle").textContent = "一条可点的演进长河：从时间、不可能三角、共识之争，到万卡时代的验证武器";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${toneVar(m.tone, "stroke")}">${m.year} ${esc(m.name)}</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        "ok",
        "演进主线",
        "12 个里程碑",
        [
          { label: "选中里程碑", val: `${m.year} ${m.name}`, cls: m.tone },
          { label: "对应章节实验", val: `Tab ${m.tab + 1}`, cls: "blue" },
          { label: "主线", val: m.desc, cls: "" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>跳到对应实验</span></div>
        <div class="ctrl-group">
          <div class="btn-row">
            <button class="action-btn" data-tl-go="${m.tab}" type="button">进入「${esc(m.name)}」实验 →</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>也可以直接点上方时间河上的任一里程碑圆点</span></div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "这条长河在讲一个什么故事？",
        `<p>分布式算法不是一堆散点名词，而是一条清晰的「撞墙 → 破局」演进链：先有人给时间和因果下定义（Lamport），接着发现「会撒谎的节点」难缠到要 3f+1（拜占庭），再发现就算没人撒谎、光断网就足以让一致和可用二选一（CAP），然后 Paxos/Raft 把「如何达成共识」一步步做到人能写对，最后工业界用 TLA+ 和确定性仿真给魔改验钞。每个阶段的痛，都长出了下一个阶段的解决方案。</p>`,
        "../README/",
        "DIST-00 全书地图与阅读路径"
      );

      $("controls-panel").querySelectorAll("[data-tl-go]").forEach((b) => {
        b.onclick = () => { switchTab(Number(b.dataset.tlGo)); };
      });
      $("stage-host").querySelectorAll("[data-tl]").forEach((g) => {
        g.onclick = () => { this.sel = Number(g.dataset.tl); this.render(); };
      });
    },
    next() { this.sel = (this.sel + 1) % this.milestones.length; this.render(); },
    prev() { this.sel = (this.sel - 1 + this.milestones.length) % this.milestones.length; this.render(); },
    seek(i) { this.sel = i % this.milestones.length; this.render(); },
    reset() { stopPlayback(); this.sel = 8; this.render(); },
  };

  /* ========================================================================
     TAB 1: 拜占庭将军故事 → 为什么需要 Raft（共识从哪来）
     ======================================================================== */

  const tabStory = {
    scene: "byz", // "byz" | "raft"
    proto: "oral", // "oral" | "signed"
    n: 4,
    f: 1,
    demon: "crash", // "crash" | "partition" | "reorder"
    oral: { a2: "attack", a3: "attack", b2: "attack", b3: "retreat" },

    byzNeed() {
      return this.proto === "oral" ? 3 * this.f + 1 : this.f + 2;
    },
    byzOk() {
      return this.n >= this.byzNeed();
    },
    byzMajorityConfused() {
      // In oral mode the commander is the traitor: lieutenants receive contradictory votes.
      return this.proto === "oral" && this.f >= 1;
    },

    setN(n) {
      this.n = Math.max(3, Math.min(9, n));
      if (this.f > this.maxF()) this.f = this.maxF();
    },
    maxF() {
      return this.proto === "oral" ? Math.max(0, Math.floor((this.n - 1) / 3)) : Math.max(0, this.n - 2);
    },

    render() {
      $("stage-title").textContent =
        this.scene === "byz"
          ? "第一幕 · 拜占庭将军：当节点会撒谎，达成共识有多难"
          : "第二幕 · Raft 的破局假设：节点只崩溃、不撒谎";
      const tl = $("timeline-slider");
      tl.min = 0;
      tl.max = 0;
      tl.value = 0;
      $("timeline-counter").textContent = "— / —";

      if (this.scene === "byz") this.renderByz();
      else this.renderRaft();
    },

    renderByz() {
      const W = 780;
      const H = 470;
      const cx = W / 2;
      const cy = 218;
      const R = 158;
      const ok = this.byzOk();
      const need = this.byzNeed();
      const N = this.n;
      const F = this.f;
      const confused = this.byzMajorityConfused();

      const pts = [];
      for (let i = 0; i < N; i++) {
        const ang = -Math.PI / 2 + (i * 2 * Math.PI) / N;
        pts.push({ x: cx + R * Math.cos(ang), y: cy + R * Math.sin(ang) });
      }
      const posOf = (idx) => (idx === 0 ? { x: cx, y: cy } : pts[idx - 1]);

      let svg = "";
      // Walls of the besieged city
      svg += sketchCircle(cx, cy, 40, { seed: "byz-city", fill: "var(--paper-panel)", stroke: "var(--ink)", width: 2 });
      svg += svgText(cx, cy - 2, "孤城", { size: 15, hand: true, weight: 700 });
      svg += svgText(cx, cy + 17, "待攻占", { size: 10.5, mono: true, fill: "var(--ink-muted)" });

      // Messenger links
      const oral = this.proto === "oral";
      const mkMsg = (fromIdx, toIdx, msg, traitorLink) => {
        const a = posOf(fromIdx);
        const b = posOf(toIdx);
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const d = Math.hypot(dx, dy) || 1;
        const pad = fromIdx === 0 ? 46 : 30;
        const padB = 30;
        const x1 = a.x + (dx / d) * pad;
        const y1 = a.y + (dy / d) * pad;
        const x2 = b.x - (dx / d) * padB;
        const y2 = b.y - (dy / d) * padB;
        const tone = traitorLink ? "red" : msg === "attack" ? "green" : "blue";
        svg += sketchArrow(x1, y1, x2, y2, {
          seed: `byz-m-${fromIdx}-${toIdx}-${msg}`,
          stroke: toneVar(tone, "stroke"),
          width: traitorLink ? 2.8 : 2,
          dashed: traitorLink ? "6 4" : false,
        });
        const midx = (x1 + x2) / 2;
        const midy = (y1 + y2) / 2;
        const lbl = msg === "attack" ? "进攻" : "撤退";
        svg += `<g><rect x="${f1(midx - 24)}" y="${f1(midy - 12)}" width="48" height="16" rx="7" fill="var(--paper-bg)" stroke="${toneVar(tone, "stroke")}" stroke-width="1.2" opacity="0.96"/>`;
        svg += svgText(midx, midy, lbl, { size: 10, weight: 700, fill: toneVar(tone, "text") });
        svg += `</g>`;
      };

      if (oral) {
        // Traitor commander tells 1&2 attack, 3 retreat; honest commander broadcasts one order.
        const cmdTraitor = F >= 1;
        const order = (idx) => {
          if (!cmdTraitor) return "attack";
          return idx === 3 ? "retreat" : "attack";
        };
        for (let i = 1; i < N; i++) mkMsg(0, i, order(i), cmdTraitor && order(i) === "retreat");
        // Lieutenant 2 relays votes to 3; lieutenant 3 relays to 2.
        const o = this.oral;
        if (N >= 3) {
          mkMsg(2, 3, o.a2, false); // 2 tells 3 what 2 heard from commander
          mkMsg(3, 2, o.b3, true); // 3 relays what traitor told it (retreat)
        }
      } else {
        // Signed mode: commander signs a single order everyone can verify & forward.
        for (let i = 1; i < N; i++) mkMsg(0, i, "attack", false);
        if (N >= 3) {
          const a = posOf(1);
          const b = posOf(N - 1);
          svg += sketchArrow(a.x + 20, a.y + 6, b.x - 20, b.y - 6, {
            seed: "byz-signed-relay",
            stroke: "var(--blue-stroke)",
            width: 1.8,
            dashed: "4 3",
          });
        }
      }

      // Generals
      for (let i = 0; i < N; i++) {
        const p = posOf(i);
        const isCmd = i === 0;
        const isTraitor = i <= F - 1; // traitors are the first F nodes (node 0 = commander when F>=1)
        const rr = isCmd ? 34 : 28;
        const idxLabel = isCmd ? "主帅" : `将军 ${i}`;
        const tone = isTraitor ? "red" : isCmd ? "amber" : "green";
        svg += sketchCircle(p.x, p.y, rr, {
          seed: `byz-g-${i}`,
          fill: toneVar(tone, "fill"),
          stroke: toneVar(tone, "stroke"),
          width: isTraitor ? 2.8 : 2.2,
          shadow: !isTraitor,
          dashed: isTraitor,
        });
        if (isTraitor) {
          svg += sketchLine(p.x - 16, p.y - 16, p.x + 16, p.y + 16, { stroke: "var(--red-stroke)", width: 2.4, single: true });
          svg += sketchLine(p.x + 16, p.y - 16, p.x - 16, p.y + 16, { stroke: "var(--red-stroke)", width: 2.4, single: true });
        }
        svg += svgText(p.x, p.y + (isCmd ? 1 : 0), idxLabel, { size: isCmd ? 13.5 : 12, hand: true, weight: 700, fill: toneVar(tone, "text") });
        svg += svgText(p.x, p.y + rr + 15, isTraitor ? "叛徒·可撒谎" : isCmd ? "发起人" : "忠诚", {
          size: 10.5,
          mono: true,
          fill: isTraitor ? "var(--red-stroke)" : "var(--ink-muted)",
        });
      }

      // Outcome stamp
      const verdictTone = ok ? "green" : "red";
      if (!ok && F >= 1) awardBadge("byz_flip");
      const verdictTxt = ok
        ? `✓ N=${N} ≥ ${need}，忠诚将军能一致行动`
        : `✗ N=${N} < ${need}，忠诚将军被骗得互相矛盾`;
      svg += `<g><rect x="${cx - 200}" y="${H - 46}" width="400" height="34" rx="9" fill="${toneVar(verdictTone, "fill")}" stroke="${toneVar(verdictTone, "stroke")}" stroke-width="2.2"/>`;
      svg += svgText(cx, H - 24, verdictTxt, { size: 13.5, weight: 700, fill: toneVar(verdictTone, "text") });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(
        oral
          ? confused
            ? "口信模式 + 主帅是叛徒：将军 2 收到『进攻』，将军 3 收到『撤退』——忠诚将军互相转发后各执一词，无法达成一致。"
            : "口信模式 + 主帅忠诚：只要叛徒不超过容忍数，多数派口径一致即可齐攻。"
          : "签名模式：每条命令带不可伪造签名，叛徒改不了内容、也造不出第二条——可容忍叛徒数从 3f+1 降到 f+2。",
        !ok
      );
      setPlaybackUI(0, 0, false);

      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${ok ? "var(--green-stroke)" : "var(--red-stroke)"}">${this.proto === "oral" ? `口信 3f+1` : `签名 f+2`}</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        ok ? "ok" : "violated",
        "拜占庭门槛（能扛几个叛徒）",
        ok ? "可容忍" : "扛不住",
        [
          { label: "将军总数 N", val: String(N), cls: "blue" },
          { label: "叛徒数 f", val: String(F), cls: F > 0 ? "red" : "green" },
          { label: "所需最小 N", val: this.proto === "oral" ? `3f+1 = ${need}` : `f+2 = ${need}`, cls: "amber" },
          { label: "结论", val: ok ? "能一致" : "被搅乱", cls: ok ? "green" : "red" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>拜占庭将军沙盘</span></div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>两幕剧情</span></div>
          <div class="seg-control">
            <button class="seg-btn ${this.scene === "byz" ? "active" : ""}" data-story-scene="byz" type="button">第一幕 · 拜占庭</button>
            <button class="seg-btn ${this.scene === "raft" ? "active" : ""}" data-story-scene="raft" type="button">第二幕 · Raft 破局</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>信能伪造吗（消息类型）</span></div>
          <div class="seg-control">
            <button class="seg-btn ${oral ? "active danger-active" : ""}" data-story-proto="oral" type="button">口信（可造假）</button>
            <button class="seg-btn ${!oral ? "active green-active" : ""}" data-story-proto="signed" type="button">签名（不可伪造）</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>将军总数 N = <strong>${N}</strong></span></div>
          <input class="ctrl-slider" type="range" min="3" max="9" step="1" value="${N}" data-story-n />
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>叛徒数 f = <strong>${F}</strong>（最多 ${this.maxF()}）</span></div>
          <input class="ctrl-slider" type="range" min="0" max="${this.maxF()}" step="1" value="${Math.min(F, this.maxF())}" data-story-f />
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>快速看「为什么会翻车」</span></div>
          <div class="btn-row">
            <button class="action-btn danger" data-story-demo="oral-fail" type="button">口信：3人扛不住1叛徒</button>
            <button class="action-btn" data-story-demo="oral-ok" type="button">口信：4人刚好扛住</button>
            <button class="action-btn" data-story-demo="signed" type="button">签名：3人就够</button>
          </div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "拜占庭将军问题到底难在哪？",
        `<p>一群将军围住一座城，只能靠送口信约定「齐攻 / 齐撤」。只要有一个<strong>叛徒</strong>故意对不同人说不同的话，忠诚将军就可能被骗得一半进攻一半撤退，全军覆没。</p>
         <ul>
           <li><strong>口信（可伪造）</strong>：要扛住 <code>f</code> 个叛徒，至少要有 <code>3f+1</code> 个将军——3 个人连 1 个叛徒都扛不住。这就是 PBFT 贵的原因。</li>
           <li><strong>签名（不可伪造）</strong>：叛徒改不了消息内容，<code>f+2</code> 人就够。密码学把门槛从 3f+1 砍到接近一半。</li>
           <li><strong>关键洞察</strong>：难的不是「人会挂」，是「人会说谎」。把「说谎」换成「只会崩溃」，问题立刻简单一个数量级——这就是下一幕 Raft 的出发点。</li>
         </ul>`,
        "../17-bft-evolution/",
        "DIST-17 拜占庭容错：两将军、PBFT 与 HotStuff"
      );

      $("controls-panel").querySelectorAll("[data-story-scene]").forEach((b) => {
        b.onclick = () => {
          this.scene = b.dataset.storyScene;
          this.render();
        };
      });
      $("controls-panel").querySelectorAll("[data-story-proto]").forEach((b) => {
        b.onclick = () => {
          this.proto = b.dataset.storyProto;
          if (this.f > this.maxF()) this.f = this.maxF();
          this.render();
        };
      });
      const nSlider = $("controls-panel").querySelector("[data-story-n]");
      if (nSlider)
        nSlider.oninput = (e) => {
          this.setN(Number(e.target.value));
          this.render();
        };
      const fSlider = $("controls-panel").querySelector("[data-story-f]");
      if (fSlider)
        fSlider.oninput = (e) => {
          this.f = Math.min(Number(e.target.value), this.maxF());
          this.render();
        };
      $("controls-panel").querySelectorAll("[data-story-demo]").forEach((b) => {
        b.onclick = () => {
          const k = b.dataset.storyDemo;
          if (k === "oral-fail") {
            this.proto = "oral";
            this.n = 3;
            this.f = 1;
          } else if (k === "oral-ok") {
            this.proto = "oral";
            this.n = 4;
            this.f = 1;
          } else if (k === "signed") {
            this.proto = "signed";
            this.n = 3;
            this.f = 1;
          }
          this.render();
        };
      });
    },

    renderRaft() {
      const W = 780;
      const H = 470;
      const cx = 235;
      const cy = 232;
      const demon = this.demon;
      let svg = "";

      // Three Raft pillars on the right
      const pillars = [
        { name: "Leader 唯一日志流", desc: "同一时刻只有一个主发号施令，冲突被序列化", tone: "blue" },
        { name: "多数派 2f+1", desc: "凑齐过半数即认定有效，少数派永远说不过多数", tone: "green" },
        { name: "Term 逻辑时钟", desc: "换届一次 Term+1，旧主的过期命令直接被拒", tone: "amber" },
      ];
      pillars.forEach((p, i) => {
        const px = 452;
        const py = 66 + i * 128;
        svg += sketchRect(px, py, 300, 104, {
          seed: `raft-p-${i}`,
          fill: "var(--paper-card)",
          stroke: toneVar(p.tone, "stroke"),
          width: 2.2,
          shadow: true,
        });
        svg += svgText(px + 20, py + 32, `${i + 1}. ${p.name}`, { anchor: "start", size: 14.5, hand: true, weight: 700, fill: toneVar(p.tone, "text") });
        svg += svgText(px + 20, py + 60, p.desc, { anchor: "start", size: 11.5, fill: "var(--ink-muted)" });
        const tag = demon === "crash" && i === 1 ? "专克『崩溃』" : demon === "partition" && i === 2 ? "专克『分区』" : demon === "reorder" && i === 0 ? "专克『乱序』" : "";
        if (tag) {
          svg += `<g><rect x="${px + 12}" y="${py + 70}" width="118" height="24" rx="8" fill="${toneVar(p.tone, "fill")}" stroke="${toneVar(p.tone, "stroke")}" stroke-width="2"/>`;
          svg += svgText(px + 71, py + 86, tag, { size: 11.5, weight: 700, fill: toneVar(p.tone, "text") });
          svg += `</g>`;
        }
      });

      // 5-node Raft cluster (left), one node is the active demon victim
      const nodes = ["S1", "S2", "S3", "S4", "S5"];
      const center = { x: cx, y: cy };
      const ringR = 118;
      const pos = nodes.map((n, i) => {
        if (n === "S1") return center;
        const ang = -Math.PI / 2 + ((i - 1) * 2 * Math.PI) / 4;
        return { x: center.x + ringR * Math.cos(ang), y: center.y + ringR * Math.sin(ang) };
      });
      // links
      const links = [
        [0, 1], [0, 2], [0, 3], [0, 4],
      ];
      links.forEach(([a, b], li) => {
        const cut = demon === "partition" && (a === 0 || b === 0) && (a === 3 || b === 3 || a === 4 || b === 4);
        svg += sketchLine(pos[a].x, pos[a].y, pos[b].x, pos[b].y, {
          seed: `raft-lk-${li}`,
          stroke: cut ? "var(--red-stroke)" : "var(--paper-border)",
          width: cut ? 2.6 : 1.8,
          dashed: cut ? true : true,
        });
        if (cut) {
          const mx = (pos[a].x + pos[b].x) / 2;
          const my = (pos[a].y + pos[b].y) / 2;
          svg += svgText(mx, my, "✂", { size: 16, fill: "var(--red-stroke)" });
        }
      });

      nodes.forEach((n, i) => {
        const p = pos[i];
        const isLeader = n === "S1";
        const isCrashed = demon === "crash" && n === "S1";
        const isPartitioned = demon === "partition" && (n === "S4" || n === "S5");
        const isStale = demon === "reorder" && n === "S5";
        const dead = isCrashed;
        const tone = dead ? "slate" : isLeader ? "amber" : isPartitioned ? "slate" : "green";
        svg += sketchCircle(p.x, p.y, isLeader ? 30 : 24, {
          seed: `raft-n-${n}`,
          fill: toneVar(tone, "fill"),
          stroke: toneVar(tone, "stroke"),
          width: isLeader ? 2.6 : 2,
          dashed: dead || isPartitioned,
          shadow: !dead && !isPartitioned,
        });
        if (dead) {
          svg += sketchLine(p.x - 17, p.y - 17, p.x + 17, p.y + 17, { stroke: "var(--red-stroke)", width: 2.4, single: true });
          svg += sketchLine(p.x + 17, p.y - 17, p.x - 17, p.y + 17, { stroke: "var(--red-stroke)", width: 2.4, single: true });
        }
        svg += svgText(p.x, p.y + 4, n, { size: 13, weight: 700, fill: dead ? "var(--ink-muted)" : "var(--ink)" });
        const role = dead ? "CRASH" : isLeader ? "LEADER" : isStale ? "STALE MSG" : isPartitioned ? "孤岛" : "Follower";
        svg += svgText(p.x, p.y + (isLeader ? 44 : 38), role, {
          size: 9.5,
          mono: true,
          fill: dead ? "var(--red-stroke)" : isLeader ? "var(--amber-stroke)" : "var(--ink-muted)",
        });
      });

      // Assumption stamp
      svg += `<g><rect x="${cx - 196}" y="${H - 48}" width="392" height="36" rx="9" fill="var(--green-fill)" stroke="var(--green-stroke)" stroke-width="2.2"/>`;
      svg += svgText(cx, H - 25, "前提：节点只崩溃、不撒谎 → 门槛从 3f+1 砍到 2f+1", { size: 13, weight: 700, fill: "var(--green-text)" });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      const demonCaption =
        demon === "crash"
          ? "崩溃（Crash）：主挂了不可怕，多数派重新选一个新主，日志前缀完全一致，客户端无感知。"
          : demon === "partition"
          ? "网络分区（Partition）：少数派孤岛凑不齐过半选票，无法选主；多数派继续服务，恢复后用新主日志追平。"
          : "消息乱序 / 迟到（Reorder）：迟到的旧主命令带有小 Term，被新主直接拒收——Term 就是逻辑的「时间戳」。";
      setCaption(demonCaption, false);
      setPlaybackUI(0, 0, false);

      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:var(--green-stroke)">2f+1 · 多数派</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        "ok",
        "Raft 的破局点（Crash-Fault 假设）",
        "把难题降级",
        [
          { label: "故障模型", val: "崩溃/分区/乱序，但不撒谎", cls: "blue" },
          { label: "共识门槛", val: "多数派 N/2+1（如 3/5）", cls: "green" },
          { label: "对比拜占庭", val: "3f+1 → 2f+1", cls: "amber" },
          { label: "当前演示", val: demon === "crash" ? "崩溃" : demon === "partition" ? "网络分区" : "消息乱序", cls: "" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>Raft 如何摁住三个『恶魔』</span></div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>点开一个故障，看 Raft 怎么接招</span></div>
          <div class="btn-row">
            <button class="action-btn ${demon === "crash" ? "danger" : ""}" data-story-demon="crash" type="button">① 崩溃</button>
            <button class="action-btn ${demon === "partition" ? "danger" : ""}" data-story-demon="partition" type="button">② 网络分区</button>
            <button class="action-btn ${demon === "reorder" ? "danger" : ""}" data-story-demon="reorder" type="button">③ 消息乱序/迟到</button>
          </div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "Raft 为什么能比拜占庭简单一半？",
        `<p>拜占庭假设里节点会<strong>故意撒谎</strong>，得靠 3f+1 和密码学互相捉奸，协议复杂到几乎没人能写对。但真实数据中心里，机器多半是<strong>宕机、断网、消息乱序</strong>，而不是「使坏说谎」。</p>
         <ul>
           <li><strong>换个假设，天差地别</strong>：Raft 只承诺扛「崩溃 + 网络故障」（Crash-Fault），不承诺扛「恶意撒谎」（拜占庭）。门槛立刻从 3f+1 降到 <strong>2f+1</strong>。</li>
           <li><strong>三板斧</strong>：唯一 Leader 序列化冲突（治乱序）、多数派投票（治分区少数派）、Term 逻辑时钟（治旧主复活）。</li>
           <li><strong>代价</strong>：一旦机房真的进了「会撒谎」的节点（被入侵、配置错乱伪造消息），Raft 也会崩——所以公链/跨机构才不得不用更贵的 PBFT。工程上是「按威胁模型选协议」。</li>
         </ul>`,
        "../06-raft-design/",
        "DIST-06 Raft 设计哲学与四个暗礁"
      );

      $("controls-panel").querySelectorAll("[data-story-demon]").forEach((b) => {
        b.onclick = () => {
          this.demon = b.dataset.storyDemon;
          this.render();
        };
      });
    },

    next() {},
    prev() {},
    seek() {},
    reset() {
      stopPlayback();
      this.scene = "byz";
      this.proto = "oral";
      this.n = 4;
      this.f = 1;
      this.demon = "crash";
      this.render();
    },
  };

  /* ========================================================================
     TAB 1: Raft Figure 8 幽灵覆盖 (DIST-06)
     ======================================================================== */

  const tab0 = {
    mode: "naive", // "naive" | "raft542"
    step: 0,
    getFrames() {
      const naiveFrames = [
        {
          tag: "(a) T2 写入与部分复制",
          leader: "S1",
          crashed: [],
          commitIdx: 1,
          violated: false,
          logs: {
            S1: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2" }],
            S2: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2" }],
            S3: [{ t: 1, k: "x=1" }],
            S4: [{ t: 1, k: "x=1" }],
            S5: [{ t: 1, k: "x=1" }],
          },
          caption: "S1 在 Term 2 当选 Leader，将槽位 #2 (T2, y=2) 复制到 S2（共 2/5，尚未过半）。",
          note: "一切正常开始：槽位 #1 (T1, x=1) 已在全集群提交；槽位 #2 (T2, y=2) 目前仅落在 S1 与 S2。",
        },
        {
          tag: "(b) S1 崩溃，S5 在 T3 写入冲突日志",
          leader: "S5",
          crashed: ["S1"],
          commitIdx: 1,
          violated: false,
          logs: {
            S1: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2" }],
            S2: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2" }],
            S3: [{ t: 1, k: "x=1" }],
            S4: [{ t: 1, k: "x=1" }],
            S5: [{ t: 1, k: "x=1" }, { t: 3, k: "y=9" }],
          },
          caption: "S1 崩溃；S5 拿到 S3/S4/S5 三票在 Term 3 当选，在槽位 #2 写入 (T3, y=9)，尚未复制到他人即崩溃。",
          note: "注意冲突已埋下：S1/S2 的 #2 是 (T2, y=2)，而 S5 的 #2 是更高任期的 (T3, y=9)。",
        },
        {
          tag: "(c) S1 复活于 T4，补齐 #2 到 3/5 并误提交！",
          leader: "S1",
          crashed: ["S5"],
          commitIdx: 2,
          violated: false,
          warn: true,
          logs: {
            S1: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2", ghost: true }],
            S2: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2", ghost: true }],
            S3: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2", ghost: true }],
            S4: [{ t: 1, k: "x=1" }],
            S5: [{ t: 1, k: "x=1" }, { t: 3, k: "y=9" }],
          },
          caption: "危险！S1 重启并在 Term 4 拿 S1/S2/S3/S4 选票当选，把旧任期 #2 (T2, y=2) 补复制到 S3（3/5 多数派），朴素规则立刻宣布 y=2 已提交！",
          note: "致命漏洞触发前夜：S1 仅仅因为数出 3/5 副本，就提交了前任期 T2 的条目，却没有提交任何当前任期 T4 的条目。",
        },
        {
          tag: "(d) S1 再次崩溃，S5 复活凭 T3 赢选票并覆盖已提交日志！",
          leader: "S5",
          crashed: ["S1"],
          commitIdx: 2,
          violated: true,
          logs: {
            S1: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2", ghost: true }],
            S2: [{ t: 1, k: "x=1" }, { t: 3, k: "y=9", conflict: true }],
            S3: [{ t: 1, k: "x=1" }, { t: 3, k: "y=9", conflict: true }],
            S4: [{ t: 1, k: "x=1" }, { t: 3, k: "y=9", conflict: true }],
            S5: [{ t: 1, k: "x=1" }, { t: 3, k: "y=9", conflict: true }],
          },
          caption: "SAFETY VIOLATION！S5 末条任期 T3 > S2/S3 的 T2，合法赢得 S2/S3/S4/S5 四票当选 T5 Leader，强行把已向客户端确认提交的 y=2 覆写成 y=9！",
          note: "这就是 Ongaro 论文 Figure 8 的经典幽灵覆盖——ClickHouse Keeper #134150 跨任期残留 match_index 亦会产生同构灾难。",
        },
      ];
      const safeFrames = [
        naiveFrames[0],
        naiveFrames[1],
        {
          tag: "(c) Raft §5.4.2：S1 在 T4 拒绝仅靠计数提交旧任期 T2 条目",
          leader: "S1",
          crashed: ["S5"],
          commitIdx: 1,
          violated: false,
          logs: {
            S1: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2" }, { t: 4, k: "no-op", cur: true }],
            S2: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2" }, { t: 4, k: "no-op", cur: true }],
            S3: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2" }, { t: 4, k: "no-op", cur: true }],
            S4: [{ t: 1, k: "x=1" }],
            S5: [{ t: 1, k: "x=1" }, { t: 3, k: "y=9" }],
          },
          caption: "Raft §5.4.2 生效：S1 禁止直接提交 T2 条目，必须先在槽位 #3 复制当前任期 T4 的 no-op 到多数派（S1/S2/S3）。",
          note: "直到 #3 (T4, no-op) 落满 3/5 节点，S1 才将 commitIndex 一次性推进到 3，顺带「间接提交」了前缀里的 #2 (T2, y=2)。",
        },
        {
          tag: "(d) S1 崩溃后 S5 竞选：T3 < T4 惨败，已提交条目固若金汤",
          leader: "S2",
          crashed: ["S1"],
          commitIdx: 3,
          violated: false,
          logs: {
            S1: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2" }, { t: 4, k: "no-op", cur: true }],
            S2: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2" }, { t: 4, k: "no-op", cur: true }],
            S3: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2" }, { t: 4, k: "no-op", cur: true }],
            S4: [{ t: 1, k: "x=1" }, { t: 2, k: "y=2" }, { t: 4, k: "no-op", cur: true }],
            S5: [{ t: 1, k: "x=1" }, { t: 3, k: "y=9" }],
          },
          caption: "安全守住！S5 尝试竞选但末条任期 T3 < S2/S3 的 T4，仅获 S4/S5 两票落选；拥有完整日志的 S2 当选并覆写 S5 的孤儿 T3 条目。",
          note: "日志匹配 + 当前任期提交规则联手封死了 S5 的当选路径，StateMachineSafety 100% 成立。",
        },
      ];
      return this.mode === "naive" ? naiveFrames : safeFrames;
    },
    render() {
      const frames = this.getFrames();
      this.step = Math.max(0, Math.min(this.step, frames.length - 1));
      const f = frames[this.step];

      $("stage-title").textContent = "Raft Figure 8 幽灵覆盖对比实验";
      $("stage-subtitle").textContent =
        this.mode === "naive"
          ? "当前模式：朴素多数派计数（关闭 §5.4.2，按副本数直接提交旧任期日志）"
          : "当前模式：标准 Raft §5.4.2（仅允许按计数提交当前任期日志，间接锁死旧任期）";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${f.violated ? "var(--red-stroke)" : "var(--blue-stroke)"}">${esc(f.tag)}</span>`;

      const W = 760;
      const H = 415;
      let svg = "";

      // Top mini-cluster status strip
      const nodes = ["S1", "S2", "S3", "S4", "S5"];
      nodes.forEach((n, i) => {
        const cx = 105 + i * 138;
        const cy = 54;
        const dead = f.crashed.includes(n);
        const isL = f.leader === n;
        const fill = dead ? "var(--slate-fill)" : isL ? "var(--amber-fill)" : "var(--blue-fill)";
        const stroke = dead ? "var(--slate-stroke)" : isL ? "var(--amber-stroke)" : "var(--blue-stroke)";
        svg += sketchCircle(cx, cy, 28, {
          seed: `f8-n-${n}`,
          fill,
          stroke,
          dashed: dead,
          shadow: !dead,
        });
        svg += svgText(cx, cy + 4, n, { size: 15, weight: 700, fill: dead ? "var(--ink-muted)" : "var(--ink)" });
        const roleTxt = dead ? "CRASHED" : isL ? "LEADER" : "Follower";
        svg += svgText(cx, cy + 44, roleTxt, {
          size: 11,
          mono: true,
          fill: dead ? "var(--red-stroke)" : isL ? "var(--amber-stroke)" : "var(--ink-muted)",
        });
        if (dead) {
          svg += sketchLine(cx - 18, cy - 18, cx + 18, cy + 18, { stroke: "var(--red-stroke)", width: 2.6, single: true });
          svg += sketchLine(cx + 18, cy - 18, cx - 18, cy + 18, { stroke: "var(--red-stroke)", width: 2.6, single: true });
        }
      });

      // Divider
      svg += sketchLine(24, 115, W - 24, 115, { stroke: "var(--paper-border)", width: 1.5, dashed: true });
      svg += svgText(36, 138, "各节点持久化日志纸带（槽位 #1 ~ #3）", { anchor: "start", size: 13.5, hand: true });
      svg += svgText(W - 30, 138, `commitIndex = ${f.commitIdx}`, {
        anchor: "end",
        size: 12.5,
        mono: true,
        fill: f.violated ? "var(--red-stroke)" : "var(--green-stroke)",
      });

      // Log tapes per node
      const slotW = 148;
      const slotH = 38;
      const startX = 115;
      nodes.forEach((n, rowIdx) => {
        const y = 156 + rowIdx * 50;
        const dead = f.crashed.includes(n);
        svg += svgText(58, y + 24, n + (f.leader === n ? " ★" : ""), {
          size: 14,
          weight: 700,
          mono: true,
          fill: dead ? "var(--ink-muted)" : f.leader === n ? "var(--amber-stroke)" : "var(--ink)",
        });
        const entries = f.logs[n] || [];
        for (let s = 0; s < 3; s++) {
          const sx = startX + s * (slotW + 16);
          const e = entries[s];
          if (!e) {
            svg += sketchRect(sx, y, slotW, slotH, {
              seed: `f8-e-${n}-${s}`,
              fill: "var(--paper-panel)",
              stroke: "var(--paper-border)",
              dashed: true,
              width: 1.4,
            });
            svg += svgText(sx + slotW / 2, y + 23, `#${s + 1} (空)`, { size: 11.5, mono: true, fill: "var(--ink-muted)" });
          } else {
            let tone = e.t === 1 ? "green" : e.t === 2 ? "blue" : e.t === 3 ? "purple" : "teal";
            if (e.conflict) tone = "red";
            else if (e.ghost) tone = "amber";
            svg += sketchRect(sx, y, slotW, slotH, {
              seed: `f8-c-${n}-${s}-${e.t}`,
              fill: toneVar(tone, "fill"),
              stroke: toneVar(tone, "stroke"),
              width: e.conflict || e.ghost ? 2.6 : 1.8,
              shadow: !!(e.conflict || e.cur),
            });
            svg += svgText(sx + slotW / 2, y + 17, `#${s + 1}  T${e.t} · ${e.k}`, {
              size: 12.5,
              mono: true,
              weight: 700,
              fill: toneVar(tone, "text"),
            });
            const sub = e.conflict
              ? "已覆写旧提交!"
              : e.ghost
              ? "误标 Committed"
              : e.cur
              ? "本任期锁前缀"
              : s + 1 <= f.commitIdx
              ? "Committed"
              : "Uncommitted";
            svg += svgText(sx + slotW / 2, y + 32, sub, {
              size: 10.5,
              fill: e.conflict ? "var(--red-stroke)" : "var(--ink-muted)",
            });
          }
        }
      });

      // Commit line marker
      const commitX = startX + f.commitIdx * (slotW + 16) - 8;
      svg += sketchLine(commitX, 148, commitX, H - 10, {
        stroke: f.violated ? "var(--red-stroke)" : "var(--green-stroke)",
        width: 2.2,
        dashed: "7 4",
      });

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(f.caption, f.violated);
      if (f.violated) awardBadge("fig8_ghost");
      setPlaybackUI(this.step, frames.length, true);
      $("invariant-panel").innerHTML = renderStatusCard(
        f.violated ? "violated" : f.warn ? "warn" : "ok",
        f.violated ? "StateMachineSafety 击穿" : f.warn ? "危险：提交了旧任期条目" : "StateMachineSafety 成立",
        f.violated ? "VIOLATED" : f.warn ? "AT RISK" : "OK",
        [
          { label: "当前 Leader", val: f.leader, cls: "blue" },
          { label: "Commit 游标", val: `#${f.commitIdx}`, cls: f.violated ? "red" : "green" },
          { label: "规则开关", val: this.mode === "naive" ? "朴素计数" : "Raft §5.4.2", cls: this.mode === "naive" ? "red" : "green" },
          { label: "S5 选票预测", val: this.mode === "naive" ? "4/5 胜出" : "2/5 落选", cls: this.mode === "naive" ? "red" : "green" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>提交规则开关</span></div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>选择提交判定规则</span></div>
          <div class="seg-control">
            <button class="seg-btn ${this.mode === "naive" ? "active danger-active" : ""}" data-f8-mode="naive" type="button">朴素多数派计数 (漏洞)</button>
            <button class="seg-btn ${this.mode === "raft542" ? "active green-active" : ""}" data-f8-mode="raft542" type="button">Raft §5.4.2 护栏</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>快速跳到关键帧</span></div>
          <div class="btn-row">
            <button class="action-btn" data-f8-jump="2" type="button">跳到 (c) 临界点</button>
            <button class="action-btn danger" data-f8-jump="3" type="button">跳到 (d) 终局判决</button>
          </div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "为什么不能靠副本数直接提交旧任期日志？",
        `<p>${esc(f.note)}</p>
         <ul>
           <li><strong>根因</strong>：Raft 选主只比较「最后一条日志的任期与长度」，并不感知谁曾凑齐过旧任期多数派。</li>
           <li><strong>工业映射</strong>：ClickHouse Keeper <code>#134150</code> 忘记在换主时清空 <code>match_index</code>，也会构造出同样提前提交并被覆写的事故（见 Tab 07 实时猎雷）。</li>
         </ul>`,
        "../06-raft-design/",
        "DIST-06 Raft 四个暗礁"
      );

      $("controls-panel").querySelectorAll("[data-f8-mode]").forEach((b) => {
        b.onclick = () => {
          stopPlayback();
          this.mode = b.dataset.f8Mode;
          this.render();
        };
      });
      $("controls-panel").querySelectorAll("[data-f8-jump]").forEach((b) => {
        b.onclick = () => {
          stopPlayback();
          this.step = Number(b.dataset.f8Jump);
          this.render();
        };
      });
    },
    next() {
      const len = this.getFrames().length;
      if (this.step < len - 1) this.step++;
      else stopPlayback();
      this.render();
    },
    prev() {
      if (this.step > 0) this.step--;
      this.render();
    },
    seek(i) {
      this.step = i;
      this.render();
    },
    reset() {
      stopPlayback();
      this.step = 0;
      this.render();
    },
  };

  /* ========================================================================
     TAB 2: Pre-Vote 孤岛选主风暴 (DIST-06)
     ======================================================================== */

  const tab1 = {
    preVote: false,
    tick: 0,
    isolated: new Set(["S4"]),
    clusterTerm: 1,
    leader: "S0",
    stepdowns: 0,
    nodes: {},
    history: [],
    lastMsg: "点击 SVG 上任意 Follower 节点可剪断/恢复连线，或点「推进 1 Tick」观察任期飙升。",
    initSim() {
      this.tick = 0;
      this.clusterTerm = 1;
      this.leader = "S0";
      this.stepdowns = 0;
      this.nodes = {};
      ["S0", "S1", "S2", "S3", "S4"].forEach((n) => {
        this.nodes[n] = {
          term: 1,
          role: n === "S0" ? "Leader" : "Follower",
          lastSent: "",
        };
      });
      this.history = [{ tick: 0, maxTerm: 1, clusterTerm: 1 }];
      this.lastMsg = "初始稳态：S0 为 Term 1 健康 Leader；S4 已被剪断网线成为网络孤岛。";
    },
    toggleIsolate(n) {
      if (n === this.leader && !this.isolated.has(n)) {
        this.lastMsg = "提示：请隔离 Follower 节点（S1~S4）以演示孤岛返场打断健康 Leader。";
        this.render();
        return;
      }
      if (this.isolated.has(n)) {
        this.isolated.delete(n);
        const nt = this.nodes[n].term;
        if (nt > this.clusterTerm) {
          this.clusterTerm = nt;
          this.stepdowns++;
          this.nodes[this.leader].role = "Follower";
          this.nodes[this.leader].term = nt;
          Object.keys(this.nodes).forEach((k) => {
            if (!this.isolated.has(k)) {
              this.nodes[k].term = nt;
              this.nodes[k].role = k === "S1" ? "Leader" : "Follower";
            }
          });
          this.leader = "S1";
          this.lastMsg = `孤岛 ${n} 携带更高任期 T${nt} 重新连入集群，当前主 S0 退位并触发新一轮选主（新主 S1 @ T${nt}）。`;
        } else {
          this.nodes[n].role = "Follower";
          this.nodes[n].term = this.clusterTerm;
          this.lastMsg = `分区愈合：${n} 回归集群，因任期 T${nt} 未膨胀，健康主 ${this.leader} 毫发无损！`;
        }
      } else {
        this.isolated.add(n);
        this.lastMsg = `剪断网线：${n} 被隔离开多数派，收不到 ${this.leader} 心跳。`;
      }
      this.render();
    },
    stepTick() {
      this.tick++;
      let anyBump = false;
      this.isolated.forEach((n) => {
        if (this.preVote) {
          this.nodes[n].role = "PreCandidate";
          this.nodes[n].lastSent = `PreVote(T${this.nodes[n].term + 1}) → 0 票`;
        } else {
          this.nodes[n].term += 1;
          this.nodes[n].role = "Candidate";
          this.nodes[n].lastSent = `RequestVote(T${this.nodes[n].term}) → 超时`;
          anyBump = true;
        }
      });
      const maxTerm = Math.max(...Object.values(this.nodes).map((x) => x.term));
      this.history.push({ tick: this.tick, maxTerm, clusterTerm: this.clusterTerm });
      if (this.history.length > 26) this.history.shift();
      if (this.isolated.size === 0) {
        this.lastMsg = `Tick ${this.tick}：全集群连通，${this.leader} 在 Term ${this.clusterTerm} 稳定广播心跳。`;
      } else if (this.preVote) {
        this.lastMsg = `Tick ${this.tick}：Pre-Vote 护栏生效！孤岛节点收不到过半预投票，绝不自增本地 Term（始终锁死在 T${maxTerm}）。`;
      } else if (anyBump) {
        this.lastMsg = `Tick ${this.tick}：无 Pre-Vote！孤岛节点选举超时疯狂自增 Term 至 T${maxTerm}，随时准备返场打断健康主！`;
      }
      this.render();
    },
    render() {
      if (!this.nodes.S0) this.initSim();
      const maxTerm = Math.max(...Object.values(this.nodes).map((x) => x.term));
      const stormRisk = maxTerm > this.clusterTerm;

      $("stage-title").textContent = "Pre-Vote 孤岛选主风暴实验室";
      $("stage-subtitle").textContent =
        "点击手绘拓扑上的任意 Follower 节点可剪断/重连网线；观察隔离期间 Term 曲线与恢复瞬间的影响";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${this.preVote ? "var(--green-stroke)" : "var(--red-stroke)"}">${this.preVote ? "Pre-Vote: ON" : "Pre-Vote: OFF"}</span>`;

      const W = 760;
      const H = 420;
      const cx0 = 230;
      const cy0 = 200;
      const R = 132;
      const names = ["S0", "S1", "S2", "S3", "S4"];
      const pos = {};
      names.forEach((n, i) => {
        const a = -Math.PI / 2 + (i * 2 * Math.PI) / 5;
        pos[n] = { x: cx0 + R * Math.cos(a), y: cy0 + R * Math.sin(a) };
      });

      let svg = "";
      // Links
      for (let i = 0; i < 5; i++) {
        for (let j = i + 1; j < 5; j++) {
          const a = names[i];
          const b = names[j];
          const cut = this.isolated.has(a) || this.isolated.has(b);
          svg += sketchLine(pos[a].x, pos[a].y, pos[b].x, pos[b].y, {
            seed: `pv-e-${a}-${b}`,
            stroke: cut ? "var(--red-stroke)" : "var(--paper-border)",
            width: cut ? 1.2 : 1.5,
            dashed: cut ? "4 6" : false,
            single: true,
          });
        }
      }

      // Heartbeat arrows from leader to connected followers
      names.forEach((n) => {
        if (n !== this.leader && !this.isolated.has(n)) {
          const p1 = pos[this.leader];
          const p2 = pos[n];
          const dx = p2.x - p1.x;
          const dy = p2.y - p1.y;
          const d = Math.hypot(dx, dy) || 1;
          svg += sketchArrow(
            p1.x + (dx / d) * 34,
            p1.y + (dy / d) * 34,
            p2.x - (dx / d) * 36,
            p2.y - (dy / d) * 36,
            { seed: `pv-hb-${n}`, stroke: "var(--teal-stroke)", width: 1.8 }
          );
        }
      });

      // Nodes (clickable)
      names.forEach((n) => {
        const p = pos[n];
        const st = this.nodes[n];
        const iso = this.isolated.has(n);
        const isL = n === this.leader;
        const tone = iso ? (this.preVote ? "amber" : "red") : isL ? "green" : "blue";
        if (iso) {
          svg += sketchCircle(p.x, p.y, 40, {
            seed: `pv-iso-${n}`,
            fill: "none",
            stroke: "var(--red-stroke)",
            dashed: "6 4",
            width: 1.8,
          });
        }
        svg += sketchCircle(p.x, p.y, 31, {
          seed: `pv-n-${n}`,
          fill: toneVar(tone, "fill"),
          stroke: toneVar(tone, "stroke"),
          shadow: true,
          cls: "svg-clickable",
          data: ` data-pv-node="${n}"`,
        });
        svg += `<g class="svg-clickable" data-pv-node="${n}">`;
        svg += svgText(p.x, p.y - 3, n, { size: 14.5, weight: 700, fill: toneVar(tone, "text") });
        svg += svgText(p.x, p.y + 14, `T${st.term}`, { size: 12, mono: true, fill: toneVar(tone, "text") });
        svg += `</g>`;
        svg += svgText(p.x, p.y + 49, iso ? (this.preVote ? "孤岛(PreVote)" : "孤岛(狂飙Term)") : isL ? "健康 Leader" : "Follower", {
          size: 11,
          fill: iso ? "var(--red-stroke)" : "var(--ink-muted)",
        });
      });

      // Right chart: Live Term curve
      const cx = 445;
      const cy = 58;
      const cw = 290;
      const ch = 260;
      svg += sketchRect(cx, cy, cw, ch, { seed: "pv-chart", fill: "var(--paper-bg)", stroke: "var(--ink)", shadow: true });
      svg += svgText(cx + cw / 2, cy + 24, "实时 Term 膨胀监控曲线", { size: 13.5, hand: true });
      const plotX = cx + 38;
      const plotY = cy + 44;
      const plotW = cw - 54;
      const plotH = ch - 80;
      svg += sketchLine(plotX, plotY + plotH, plotX + plotW, plotY + plotH, { stroke: "var(--ink)", width: 1.5, single: true });
      svg += sketchLine(plotX, plotY, plotX, plotY + plotH, { stroke: "var(--ink)", width: 1.5, single: true });

      const yMax = Math.max(12, maxTerm + 2);
      const ptsMax = [];
      const ptsCluster = [];
      const hLen = Math.max(1, this.history.length - 1);
      this.history.forEach((pt, idx) => {
        const px = plotX + (idx / Math.max(1, hLen)) * plotW;
        const pyMax = plotY + plotH - (pt.maxTerm / yMax) * plotH;
        const pyCl = plotY + plotH - (pt.clusterTerm / yMax) * plotH;
        ptsMax.push(`${f1(px)},${f1(pyMax)}`);
        ptsCluster.push(`${f1(px)},${f1(pyCl)}`);
      });
      if (ptsMax.length > 1) {
        svg += `<polyline points="${ptsMax.join(" ")}" fill="none" stroke="var(--red-stroke)" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>`;
        svg += `<polyline points="${ptsCluster.join(" ")}" fill="none" stroke="var(--green-stroke)" stroke-width="2.2" stroke-dasharray="5 3"/>`;
      }
      svg += svgText(plotX - 8, plotY + 6, `T${yMax}`, { anchor: "end", size: 10.5, mono: true, fill: "var(--ink-muted)" });
      svg += svgText(plotX - 8, plotY + plotH, "T0", { anchor: "end", size: 10.5, mono: true, fill: "var(--ink-muted)" });
      svg += svgText(cx + 85, cy + ch - 12, "— 孤岛最高 Term", { size: 11, fill: "var(--red-stroke)" });
      svg += svgText(cx + 215, cy + ch - 12, "-- 集群主 Term", { size: 11, fill: "var(--green-stroke)" });

      // Hint strip
      svg += svgText(cx0, H - 14, "提示：直接点击任意 Follower 圆形节点切换断网 / 恢复分区", { size: 12, fill: "var(--ink-muted)" });

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(this.lastMsg, stormRisk || this.stepdowns > 0);
      setPlaybackUI(this.tick, Math.max(this.tick + 1, 20), true);

      $("stage-host").querySelectorAll("[data-pv-node]").forEach((el) => {
        el.onclick = () => this.toggleIsolate(el.dataset.pvNode);
      });

      const statusKind = this.stepdowns > 0 ? "violated" : stormRisk ? "warn" : "ok";
      $("invariant-panel").innerHTML = renderStatusCard(
        statusKind,
        this.stepdowns > 0 ? "健康主已被迫退位" : stormRisk ? "孤岛任期正在飙升" : "集群 Term 零扰动",
        this.stepdowns > 0 ? "DISRUPTED" : stormRisk ? "RISK" : "STABLE",
        [
          { label: "孤岛最高 Term", val: `T${maxTerm}`, cls: maxTerm > this.clusterTerm ? "red" : "green" },
          { label: "健康主 Term", val: `T${this.clusterTerm}`, cls: "blue" },
          { label: "非必要切主次数", val: String(this.stepdowns), cls: this.stepdowns > 0 ? "red" : "green" },
          { label: "隔离节点", val: this.isolated.size ? [...this.isolated].join(",") : "无", cls: "amber" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>分区与 Pre-Vote 控制台</span></div>
        <div class="ctrl-group">
          <label class="toggle-row">
            <span><strong>开启 Pre-Vote 护栏</strong>（先预询再加 Term）</span>
            <input id="pv-toggle" type="checkbox" ${this.preVote ? "checked" : ""}/>
          </label>
        </div>
        <div class="ctrl-group">
          <div class="btn-row">
            <button id="pv-tick-btn" class="action-btn primary" type="button">推进 +1 Tick</button>
            <button id="pv-fast-btn" class="action-btn amber" type="button">快进 +10 Ticks</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="btn-row">
            <button id="pv-heal-btn" class="action-btn ${stormRisk ? "danger" : "green"}" type="button">${this.isolated.size ? "恢复全网分区（看返场冲击）" : "重新隔离 S4"}</button>
          </div>
        </div>
      `;

      $("pv-toggle").onchange = (e) => {
        this.preVote = e.target.checked;
        this.initSim();
        this.render();
      };
      $("pv-tick-btn").onclick = () => this.stepTick();
      $("pv-fast-btn").onclick = () => {
        for (let i = 0; i < 10; i++) this.stepTick();
      };
      $("pv-heal-btn").onclick = () => {
        if (this.isolated.size) {
          [...this.isolated].forEach((n) => this.toggleIsolate(n));
        } else {
          this.toggleIsolate("S4");
        }
      };

      $("explainer-panel").innerHTML = renderExplainer(
        "Pre-Vote 如何用 1 次免费预询消灭 Term 风暴？",
        `<p>在 2014 论文初版里，被网络隔绝的 Follower 收不到心跳就不断自增 <code>currentTerm</code>。等网线接回时，它带着极高的 Term 广播 <code>RequestVote</code>，哪怕自己日志很旧选不上，也会立刻把健康 Leader 逼退位。</p>
         <p><strong>Pre-Vote 护栏</strong>：Candidate 先发不加 Term 的 <code>PreVote(term+1)</code>；只有拿到多数派认可且对方认为原主已超时，才真正自增 <code>currentTerm</code>。</p>`,
        "../06-raft-design/",
        "DIST-06 Pre-Vote 与 CheckQuorum"
      );
    },
    next() {
      this.stepTick();
    },
    prev() {
      this.reset();
    },
    seek() {
      this.stepTick();
    },
    reset() {
      stopPlayback();
      this.isolated = new Set(["S4"]);
      this.initSim();
      this.render();
    },
  };

  /* ========================================================================
     TAB 3: Redlock + GC 停顿覆写与 Fencing Token (DIST-14)
     ======================================================================== */

  const tab2 = {
    gcSec: 15,
    ttlSec: 10,
    fencing: false,
    step: 0,
    getEvents() {
      const expired = this.gcSec > this.ttlSec;
      const steps = [
        {
          t: 0,
          label: "t=0s：Client 1 获取锁（TTL=10s, Token=#33）",
          c1State: "持锁 Token #33",
          c2State: "等待中",
          storeVal: "init",
          storeTok: 32,
          violated: false,
          blocked: false,
          desc: "Client 1 向锁服务成功申请租约，拿到单调递增 Fencing Token = 33，有效期 10 秒。",
        },
        {
          t: 2,
          label: `t=2s：Client 1 遭遇 ${this.gcSec}s Full GC 停顿（STW）`,
          c1State: `GC 冻结 ${this.gcSec}s`,
          c2State: "等待锁释放",
          storeVal: "init",
          storeTok: 32,
          violated: false,
          blocked: false,
          desc: `Client 1 刚检查完「本地锁还没过期」，JVM 立刻进入 ${this.gcSec} 秒 Stop-The-World Full GC，整个进程冻结。`,
        },
        {
          t: 10,
          label: expired ? "t=10s：锁 TTL 到期，Client 2 合法拿锁（Token=#34）并写入新值" : `t=${2 + this.gcSec}s：Client 1 在 TTL(10s) 内苏醒并安全写入`,
          c1State: expired ? "仍在 GC 中..." : "苏醒写 val=A",
          c2State: expired ? "持锁 #34 → 写 val=B" : "未获取锁",
          storeVal: expired ? "val=B (by C2)" : "val=A (by C1)",
          storeTok: expired ? 34 : 33,
          violated: false,
          blocked: false,
          desc: expired
            ? "t=10s 锁租约自动过期；Client 2 合法拿到新锁（Token=#34）并把最新数据 val=B 写入底层存储。"
            : `因为 GC 停顿只有 ${this.gcSec}s（未超过 10s 租约），Client 1 在租约期内安全写入 val=A，未发生并发重叠。`,
        },
        {
          t: 2 + this.gcSec,
          label: !expired
            ? "终局：未触发租约越界，读写安全完成"
            : this.fencing
            ? `t=${2 + this.gcSec}s：Client 1 苏醒发滞后写(Token=#33) → 存储层验票拒绝！`
            : `t=${2 + this.gcSec}s：Client 1 苏醒发滞后写 → 静默覆盖 val=B，数据损坏！`,
          c1State: expired ? "发出僵尸写 #33" : "完成",
          c2State: expired ? "以为 val=B 安全" : "空闲",
          storeVal: !expired ? "val=A (OK)" : this.fencing ? "val=B (已保护)" : "val=A (僵尸覆写!)",
          storeTok: !expired ? 33 : 34,
          violated: expired && !this.fencing,
          blocked: expired && this.fencing,
          desc: !expired
            ? "试着把右侧「Client 1 Full GC 停顿时长」滑块拖过 10s，看看停顿穿透租约会发生什么！"
            : this.fencing
            ? "防御成功！存储层比对最大已见令牌：收到的 Token #33 < 当前记录 #34，立刻返回 409 REJECT 拦截僵尸写包！"
            : "SAFETY VIOLATION！Client 1 苏醒后以为自己仍持锁，直接发出迟到写包；存储层不验票，直接把 Client 2 的 val=B 覆写损毁！",
        },
      ];
      return steps;
    },
    render() {
      const steps = this.getEvents();
      this.step = Math.max(0, Math.min(this.step, steps.length - 1));
      const cur = steps[this.step];
      const expired = this.gcSec > this.ttlSec;

      $("stage-title").textContent = "Redlock + GC 停顿覆写与 Fencing Token 实验室";
      $("stage-subtitle").textContent = `拖动 GC 停顿滑块（当前 ${this.gcSec}s vs 锁 TTL ${this.ttlSec}s）与 Fencing Token 开关，看僵尸写包如何穿透进程级锁`;
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${this.fencing ? "var(--green-stroke)" : "var(--amber-stroke)"}">${this.fencing ? "Fencing: ON" : "Fencing: OFF"}</span>`;

      const W = 760;
      const H = 400;
      const lanes = [
        { name: "Lock Service", y: 68, tone: "blue" },
        { name: "Client 1 (旧主)", y: 158, tone: "purple" },
        { name: "Client 2 (新主)", y: 248, tone: "teal" },
        { name: "Storage 存储层", y: 338, tone: cur.violated ? "red" : "green" },
      ];
      const x0 = 155;
      const xMax = 720;
      const tToX = (sec) => x0 + (Math.min(sec, 24) / 24) * (xMax - x0);

      let svg = "";
      // Time ticks
      [0, 5, 10, 15, 20].forEach((sec) => {
        const tx = tToX(sec);
        svg += sketchLine(tx, 34, tx, H - 18, { stroke: "var(--paper-border)", width: 1, dashed: "3 4", single: true });
        svg += svgText(tx, 24, `t=${sec}s`, { size: 11, mono: true, fill: sec === 10 ? "var(--amber-stroke)" : "var(--ink-muted)" });
      });

      // Lanes
      lanes.forEach((ln) => {
        svg += sketchRect(18, ln.y - 20, 122, 40, {
          seed: `rl-ln-${ln.name}`,
          fill: toneVar(ln.tone, "fill"),
          stroke: toneVar(ln.tone, "stroke"),
          shadow: true,
        });
        svg += svgText(79, ln.y + 4, ln.name, { size: 12, weight: 700, fill: toneVar(ln.tone, "text") });
        svg += sketchLine(x0, ln.y, xMax, ln.y, { stroke: "var(--ink)", width: 1.5, single: true });
      });

      // TTL bar on Lock Service (0..10s)
      const ttlEndX = tToX(10);
      svg += sketchRect(tToX(0), 54, ttlEndX - tToX(0), 26, {
        seed: "rl-ttl",
        fill: "var(--amber-fill)",
        stroke: "var(--amber-stroke)",
      });
      svg += svgText((tToX(0) + ttlEndX) / 2, 71, "Lease #33 (TTL=10s)", { size: 11, mono: true, fill: "var(--amber-text)" });

      // Step 0+: Acquire #33 arrow
      svg += sketchArrow(tToX(0.4), 82, tToX(0.8), 146, { stroke: "var(--blue-stroke)", width: 2 });

      // Step 1+: GC Pause block on Client 1
      if (this.step >= 1 && this.gcSec > 0) {
        const gx1 = tToX(2);
        const gx2 = tToX(2 + this.gcSec);
        svg += sketchRect(gx1, 138, Math.max(24, gx2 - gx1), 38, {
          seed: `rl-gc-${this.gcSec}`,
          fill: "var(--purple-fill)",
          stroke: "var(--purple-stroke)",
          dashed: true,
          shadow: true,
        });
        svg += svgText((gx1 + gx2) / 2, 161, `Full GC 冻结 ${this.gcSec}s`, { size: 11.5, weight: 700, fill: "var(--purple-text)" });
      }

      // Step 2+: Client 2 gets #34 if expired
      if (this.step >= 2 && expired) {
        const lx2 = tToX(10.5);
        svg += sketchRect(lx2, 54, tToX(21) - lx2, 26, {
          seed: "rl-ttl2",
          fill: "var(--teal-fill)",
          stroke: "var(--teal-stroke)",
        });
        svg += svgText((lx2 + tToX(21)) / 2, 71, "Lease #34 (Client 2)", { size: 11, mono: true, fill: "var(--teal-text)" });
        svg += sketchArrow(tToX(10.8), 82, tToX(11.3), 236, { stroke: "var(--teal-stroke)", width: 2 });
        svg += sketchArrow(tToX(12.2), 258, tToX(12.8), 324, { stroke: "var(--green-stroke)", width: 2.2 });
        svg += svgText(tToX(12.8) + 46, 296, "WRITE(B, #34)", { size: 11, mono: true, fill: "var(--green-stroke)" });
      }

      // Step 3: Client 1 wakes up and writes!
      if (this.step >= 3) {
        const wx = tToX(2 + this.gcSec);
        const arrowColor = cur.violated ? "var(--red-stroke)" : cur.blocked ? "var(--green-stroke)" : "var(--blue-stroke)";
        svg += sketchArrow(wx, 178, wx + 8, 324, { stroke: arrowColor, width: 2.8 });
        if (cur.blocked) {
          svg += sketchRect(wx - 58, 312, 136, 48, {
            seed: "rl-shield",
            fill: "var(--green-fill)",
            stroke: "var(--green-stroke)",
            shadow: true,
          });
          svg += svgText(wx + 10, 333, "409 REJECT!", { size: 12.5, mono: true, weight: 700, fill: "var(--green-text)" });
          svg += svgText(wx + 10, 350, "Token 33 < 34", { size: 11, mono: true, fill: "var(--green-text)" });
        } else if (cur.violated) {
          svg += sketchRect(wx - 64, 312, 148, 48, {
            seed: "rl-boom",
            fill: "var(--red-fill)",
            stroke: "var(--red-stroke)",
            shadow: true,
          });
          svg += svgText(wx + 10, 333, "数据被覆写!", { size: 12.5, weight: 700, fill: "var(--red-text)" });
          svg += svgText(wx + 10, 350, "B → 僵尸旧值 A", { size: 11, mono: true, fill: "var(--red-text)" });
        }
      }

      // Current time cursor
      const curX = tToX(cur.t);
      svg += sketchLine(curX, 34, curX, H - 14, { stroke: "var(--amber-stroke)", width: 2, dashed: "6 4", single: true });

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(cur.desc, cur.violated);
      setPlaybackUI(this.step, steps.length, true);

      $("invariant-panel").innerHTML = renderStatusCard(
        cur.violated ? "violated" : cur.blocked ? "ok" : expired ? "warn" : "ok",
        cur.violated ? "Mutual Exclusion 击穿" : cur.blocked ? "Fencing 拦截僵尸写" : "互斥安全性正常",
        cur.violated ? "CORRUPTED" : cur.blocked ? "PROTECTED" : "OK",
        [
          { label: "存储当前值", val: cur.storeVal, cls: cur.violated ? "red" : "green" },
          { label: "存储最大 Token", val: `#${cur.storeTok}`, cls: "blue" },
          { label: "GC vs TTL", val: `${this.gcSec}s / ${this.ttlSec}s`, cls: expired ? "amber" : "green" },
          { label: "Client 1 状态", val: cur.c1State, cls: "" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>GC 停顿与验票开关</span></div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>Client 1 Full GC 停顿时长</span><span class="val-pill">${this.gcSec} s</span></div>
          <input id="rl-gc" class="range-input" type="range" min="0" max="20" step="1" value="${this.gcSec}"/>
        </div>
        <div class="ctrl-group">
          <label class="toggle-row">
            <span><strong>存储层启用 Fencing Token 验票</strong></span>
            <input id="rl-fence" type="checkbox" ${this.fencing ? "checked" : ""}/>
          </label>
        </div>
        <div class="ctrl-group">
          <div class="btn-row">
            <button id="rl-jump-end" class="action-btn ${expired && !this.fencing ? "danger" : "primary"}" type="button">直接看终局写入结果</button>
          </div>
        </div>
      `;

      $("rl-gc").oninput = (e) => {
        this.gcSec = Number(e.target.value);
        this.render();
      };
      $("rl-fence").onchange = (e) => {
        this.fencing = e.target.checked;
        this.render();
      };
      $("rl-jump-end").onclick = () => {
        stopPlayback();
        this.step = 3;
        this.render();
      };

      $("explainer-panel").innerHTML = renderExplainer(
        "为什么锁服务自身保证不了互斥安全？",
        `<p>Martin Kleppmann 在 2016 年 Redlock 论战中一针见血：即便锁服务本身 100% 线性一致，只要客户端在「检查租约」和「网络发包」之间发生 GC 停顿、页交换或网卡队列拥塞，迟到的写包就必然穿透锁保护。</p>
         <p><strong>唯一解</strong>：锁服务发放严格单调递增的 <code>Fencing Token</code>（如 etcd <code>revision</code> / ZK <code>zxid</code>），并由<strong>存储层</strong>持久化最大令牌拒绝旧票。</p>`,
        "../14-locks-leases-fencing/",
        "DIST-14 锁、租约与防脑裂"
      );
    },
    next() {
      if (this.step < 3) this.step++;
      else stopPlayback();
      this.render();
    },
    prev() {
      if (this.step > 0) this.step--;
      this.render();
    },
    seek(i) {
      this.step = i;
      this.render();
    },
    reset() {
      stopPlayback();
      this.step = 0;
      this.render();
    },
  };

  /* ========================================================================
     TAB 4: 2PC 协调者阻塞 vs 3PC 分区脑裂 (DIST-12)
     ======================================================================== */

const tab3 = {
    protocol: "2pc", // "2pc" | "3pc"
    step: 0,
    getFrames() {
      if (this.protocol === "2pc") {
        return [
          {
            phase: "Phase 1: Prepare",
            coord: { state: "INIT → WAIT", alive: true },
            parts: [
              { id: "P1", state: "READY (VoteYes)", tone: "blue", locked: true },
              { id: "P2", state: "READY (VoteYes)", tone: "blue", locked: true },
              { id: "P3", state: "READY (VoteYes)", tone: "blue", locked: true },
            ],
            partition: false,
            status: "ok",
            badge: "PREPARING",
            caption: "协调者发出 Prepare，三个参与者写完 WAL 并锁住行记录，全部回复 VoteYes。",
          },
          {
            phase: "Fault: 协调者在 Commit 前崩溃",
            coord: { state: "CRASHED!", alive: false },
            parts: [
              { id: "P1", state: "UNCERTAIN (持锁阻塞)", tone: "amber", locked: true },
              { id: "P2", state: "UNCERTAIN (持锁阻塞)", tone: "amber", locked: true },
              { id: "P3", state: "UNCERTAIN (持锁阻塞)", tone: "amber", locked: true },
            ],
            partition: false,
            status: "warn",
            badge: "BLOCKED",
            caption: "协调者落盘决策前宕机！P1/P2/P3 既不敢提交也不敢回滚（不知别处是否已提交），全部进入持锁阻塞窗口。",
          },
          {
            phase: "2PC 终局：牺牲活性，守住原子安全",
            coord: { state: "等待恢复 / Raft 接管", alive: false },
            parts: [
              { id: "P1", state: "BLOCKED (Safety OK)", tone: "amber", locked: true },
              { id: "P2", state: "BLOCKED (Safety OK)", tone: "amber", locked: true },
              { id: "P3", state: "BLOCKED (Safety OK)", tone: "amber", locked: true },
            ],
            partition: false,
            status: "warn",
            badge: "SAFE · BLOCKED",
            caption: "2PC 死守 Atomicity 绝不脑裂；工业正道是用 Raft/Paxos 复制协调者消除单点，而不是换成 3PC。",
          },
        ];
      }
      return [
        {
          phase: "Phase 1: CanCommit",
          coord: { state: "WAIT → PRECOMMIT", alive: true },
          parts: [
            { id: "P1", state: "VoteYes", tone: "blue", locked: true },
            { id: "P2", state: "VoteYes", tone: "blue", locked: true },
            { id: "P3", state: "VoteYes", tone: "blue", locked: true },
          ],
          partition: false,
          status: "ok",
          badge: "PHASE 1",
          caption: "3PC 多加一轮 PreCommit 企图消除阻塞：所有参与者先完成 CanCommit 投票。",
        },
        {
          phase: "Phase 2 + 分区撕裂！",
          coord: { state: "发 PreCommit 后失联", alive: false },
          parts: [
            { id: "P1", state: "收到 PreCommit", tone: "teal", locked: true },
            { id: "P2", state: "未收到 (仍 VoteYes)", tone: "amber", locked: true },
            { id: "P3", state: "未收到 (仍 VoteYes)", tone: "amber", locked: true },
          ],
          partition: true,
          status: "warn",
          badge: "PARTITIONED",
          caption: "注入网络分区后，协调者只来得及把 PreCommit 发给左侧 P1，与右侧 P2/P3 断联。",
        },
        {
          phase: "3PC 超时自动推进 → 双边脑裂！",
          coord: { state: "失联", alive: false },
          parts: [
            { id: "P1", state: "超时 → COMMITTED!", tone: "green", locked: false },
            { id: "P2", state: "超时 → ABORTED!", tone: "red", locked: false },
            { id: "P3", state: "超时 → ABORTED!", tone: "red", locked: false },
          ],
          partition: true,
          status: "violated",
          badge: "SPLIT-BRAIN",
          caption: "ATOMICITY VIOLATED！P1 凭 PreCommit 超时自动提交，P2/P3 没收到 PreCommit 超时自动回滚——同一笔事务半提交半中止！",
        },
      ];
    },
    render() {
      const frames = this.getFrames();
      this.step = Math.max(0, Math.min(this.step, frames.length - 1));
      const f = frames[this.step];

      $("stage-title").textContent = "2PC 协调者阻塞 vs 3PC 网络分区脑裂";
      $("stage-subtitle").textContent =
        this.protocol === "2pc"
          ? "经典两阶段提交（2PC）：协调者单点崩溃导致参与者无限期持锁阻塞，但绝不破坏原子性"
          : "三阶段提交（3PC）：引入 PreCommit 超时非阻塞，却在异步网络分区下直接击穿原子性";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${f.status === "violated" ? "var(--red-stroke)" : "var(--amber-stroke)"}">${esc(f.phase)}</span>`;

      const W = 760;
      const H = 500;
      let svg = "";

      const lanes = [
        { id: "coord", label: "Coordinator", role: "事务协调者", tone: "blue" },
        { id: "p1", label: "参与者 P1", role: "VoteYES · 持锁", tone: "green" },
        { id: "p2", label: "参与者 P2", role: "VoteYES · 持锁", tone: "green" },
        { id: "p3", label: "参与者 P3", role: "VoteYES · 持锁", tone: "green" },
      ];
      const laneY0 = 86;
      const laneH = 84;
      const laneX0 = 34;
      const laneLabelW = 172;
      const lineX0 = laneX0 + laneLabelW;
      const lineX1 = W - 36;
      const tMax = 24;
      const t2x = (sec) => lineX0 + 16 + (Math.min(sec, tMax) / tMax) * (lineX1 - lineX0 - 32);
      const nodeY = {};
      lanes.forEach((ln, i) => { nodeY[ln.id] = laneY0 + i * laneH + laneH * 0.58; });

      // Swimlane headers & lane lines
      lanes.forEach((ln, i) => {
        const y = nodeY[ln.id];
        svg += sketchRect(18, y - 22, laneLabelW - 10, 46, {
          seed: `tpc-lane-${ln.id}`,
          fill: toneVar(ln.tone, "fill"),
          stroke: toneVar(ln.tone, "stroke"),
          rx: 10,
          shadow: true,
        });
        svg += svgText(laneX0 + 14, y - 2, ln.label, { anchor: "start", size: 13.5, hand: true, weight: 700, fill: toneVar(ln.tone, "text") });
        svg += svgText(laneX0 + 14, y + 17, ln.role, { anchor: "start", size: 11, mono: true, fill: "var(--ink-muted)" });
        svg += sketchLine(lineX0, y, lineX1, y, { seed: `tpc-ln-${ln.id}`, stroke: "var(--paper-border)", width: 1.4, single: true });
      });

      // Zone wall & countdown for 3PC partition (drawn between P1 & P2 after t=14)
      const partOn = this.protocol === "3pc" && this.step >= 1;
      if (partOn) {
        const ax1 = t2x(11);
        const ay1 = nodeY.p1 + 4;
        const ax2 = t2x(14);
        const ay2 = nodeY.p2 - 14;
        svg += sketchZigzag(ax1, ay1, ax2, ay2, { stroke: "var(--red-stroke)", width: 3.1 });
      }

      // Coordinator status dot
      const coordAlive = f.coord.alive;
      const cx = t2x(9.2);
      const cy = nodeY.coord;
      svg += sketchCircle(cx, cy, 16, {
        seed: "tpc-cdot",
        fill: coordAlive ? "var(--blue-fill)" : "var(--red-fill)",
        stroke: coordAlive ? "var(--blue-stroke)" : "var(--red-stroke)",
        dashed: !coordAlive,
        shadow: coordAlive,
      });
      svg += svgText(cx, cy + 63, coordAlive ? "协调者在线" : "协调者 CRASHED!", { size: 11.5, mono: true, weight: 700, fill: coordAlive ? "var(--blue-stroke)" : "var(--red-stroke)" });
      if (!coordAlive) {
        svg += sketchLine(cx - 11, cy - 11, cx + 11, cy + 11, { stroke: "var(--red-stroke)", width: 2.8, single: true });
        svg += sketchLine(cx + 11, cy - 11, cx - 11, cy + 11, { stroke: "var(--red-stroke)", width: 2.8, single: true });
        svg += sketchSpeechBubble(cx - 155, cy + 34, 144, "我崩了，别等我了！", { tone: "red", tailX: cx - 4, tailY: cy + 16 });
      }

      // Protocol builder messages
      let msgs = [];
      if (this.protocol === "2pc") {
        if (this.step >= 0) {
          msgs = [
            { t1: 1.2, t2: 3.2, from: "coord", to: "p1", label: "Prepare", tone: "blue" },
            { t1: 1.2, t2: 3.5, from: "coord", to: "p2", label: "Prepare", tone: "blue" },
            { t1: 1.2, t2: 3.9, from: "coord", to: "p3", label: "Prepare", tone: "blue" },
            { t1: 3.2, t2: 4.8, from: "p1", to: "coord", label: "VoteYes", tone: "green" },
            { t1: 3.5, t2: 5.1, from: "p2", to: "coord", label: "VoteYes", tone: "green" },
            { t1: 3.9, t2: 5.4, from: "p3", to: "coord", label: "VoteYes", tone: "green" },
          ];
        }
      } else {
        if (this.step >= 0) {
          msgs.push(
            { t1: 1, t2: 2.7, from: "coord", to: "p1", label: "CanCommit", tone: "blue" },
            { t1: 1, t2: 2.9, from: "coord", to: "p2", label: "CanCommit", tone: "blue" },
            { t1: 1, t2: 3.2, from: "coord", to: "p3", label: "CanCommit", tone: "blue" },
            { t1: 2.7, t2: 4.1, from: "p1", to: "coord", label: "VoteYes", tone: "green" },
            { t1: 2.9, t2: 4.3, from: "p2", to: "coord", label: "VoteYes", tone: "green" },
            { t1: 3.2, t2: 4.6, from: "p3", to: "coord", label: "VoteYes", tone: "green" }
          );
        }
        if (this.step >= 1) {
          msgs.push(
            { t1: 8.1, t2: 9.7, from: "coord", to: "p1", label: "PreCommit", tone: "amber" },
            { t1: 8.4, t2: 10.3, from: "coord", to: "p2", label: "PreCommit ✕ 丢失", drop: true },
            { t1: 8.7, t2: 10.8, from: "coord", to: "p3", label: "PreCommit ✕ 丢失", drop: true }
          );
        }
      }
      // Fault crash line for 2PC / 3PC progress cursor
      const ct = this.step === 0 ? 6.2 : this.step === 1 ? 13.4 : tMax - 0.2;
      msgs.forEach((m, mi) => {
        if (m.t1 > ct + 1) return;
        const x1m = t2x(m.t1);
        const x2m = t2x(Math.max(m.t1 + 0.2, Math.min(ct, m.t2)));
        const y1m = nodeY[m.from] + 4;
        const y2m = nodeY[m.to] - 4;
        if (m.drop) {
          const dropX = x1m + (x2m - x1m) * 0.64;
          const dropY = y1m + (y2m - y1m) * 0.64;
          svg += sketchLine(x1m, y1m, dropX, dropY, { seed: `tpc-d-${mi}`, stroke: "var(--red-stroke)", width: 1.8, dashed: "4 4" });
          svg += sketchLine(dropX - 9, dropY - 9, dropX + 9, dropY + 9, { stroke: "var(--red-stroke)", width: 2.8, single: true });
          svg += sketchLine(dropX + 9, dropY - 9, dropX - 9, dropY + 9, { stroke: "var(--red-stroke)", width: 2.8, single: true });
          svg += svgText(dropX + 16, dropY - 10, m.label, { size: 11, mono: true, weight: 700, fill: "var(--red-stroke)" });
        } else {
          const done = m.t2 <= ct;
          svg += sketchArrow(x1m, y1m, x2m, done ? y2m : y1m + (y2m - y1m) * 0.9, {
            seed: `tpc-am-${mi}`,
            stroke: m.tone ? toneVar(m.tone, "stroke") : "var(--blue-stroke)",
            width: 1.9,
          });
          const midX = x1m + (x2m - x1m) * 0.3;
          const midY = y1m + (y2m - y1m) * 0.3 - 10;
          svg += svgText(midX, midY, m.label, { size: 11, mono: true, weight: 650, fill: m.tone ? toneVar(m.tone, "stroke") : "var(--blue-text)" });
        }
      });

      // Participant status badges along lanes on active frame
      if (this.step > 0) {
        ["p1", "p2", "p3"].forEach((pid, i) => {
          const curState = f.parts[i] ? f.parts[i].state : "READY";
          const pTone = f.parts[i] ? f.parts[i].tone : "slate";
          const px = t2x(18.2 + i * 2.0);
          const py = nodeY[pid];
          svg += sketchRect(px, py - 20, 138, 40, {
            seed: `tpc-b-${pid}-${this.step}-${pTone}`,
            fill: toneVar(pTone, "fill"),
            stroke: toneVar(pTone, "stroke"),
            rx: 8,
            shadow: true,
          });
          svg += svgText(px + 69, py + 6, curState, { size: 11.3, mono: true, weight: 700, fill: toneVar(pTone, "text") });
        });
      }

      // Comparison row (2PC blocked vs 3PC split) on final step
      if (this.step === 2) {
        if (this.protocol === "2pc") {
          svg += sketchRect(t2x(8.5), nodeY.p1 - 22, 122, 44, { seed: "tpc-cpl-2pc", fill: "var(--amber-fill)", stroke: "var(--amber-stroke)", rx: 8 });
          svg += svgText(t2x(8.5) + 61, nodeY.p1 - 3, "BLOCKED · 零脑裂", { size: 11.5, mono: true, weight: 700, fill: "var(--amber-text)" });
        } else {
          svg += sketchRect(t2x(8.5), nodeY.p1 - 42, 128, 44, { seed: "tpc-cpl-c", fill: "var(--red-fill)", stroke: "var(--red-stroke)", rx: 8 });
          svg += svgText(t2x(8.5) + 64, nodeY.p1 - 23, "COMMITTED", { size: 11.5, mono: true, weight: 700, fill: "var(--red-stroke)" });
          svg += sketchRect(t2x(8.5), nodeY.p2 - 6, 128, 44, { seed: "tpc-cpl-a", fill: "var(--red-fill)", stroke: "var(--red-stroke)", rx: 8 });
          svg += svgText(t2x(8.5) + 64, nodeY.p2 + 13, "ABORTED", { size: 11.5, mono: true, weight: 700, fill: "var(--red-stroke)" });
        }
      }

      // Speech bubbles
      let bubTone = "amber";
      let bubText = "一切就绪：三参与者全部持锁，等协调者一声令下！";
      let bubY = H - 96;
      if (this.protocol === "2pc" && this.step === 1) {
        bubTone = "amber";
        bubText = "协调者崩溃后，P1/P2/P3 只能持锁干等——这就是 2PC 著名的协调者管理阻塞窗！";
        bubY = H - 96;
      } else if (this.protocol === "2pc" && this.step === 2) {
        bubTone = "green";
        bubText = "虽然全组堵死，但守住了原子性：没有人提交，也没有人回滚，绝不脑裂！";
        bubY = H - 96;
      } else if (this.protocol === "3pc" && this.step === 1) {
        bubTone = "red";
        bubText = "分区撕裂瞬间，P1 拿到 PreCommit；P2/P3 只听天由命计时器...";
        bubY = H - 96;
      } else if (this.protocol === "3pc" && this.step === 2) {
        bubTone = "red";
        bubText = "ATOMICITY 击穿！P1 超时转 COMMIT，P2/P3 超时转 ABORT——3PC 把安全赌给了网络永不分区！";
        bubY = H - 96;
      }
      svg += sketchSpeechBubble(34, bubY, W - 68, bubText, {
        tone: bubTone,
        seed: `tpc-bub-${this.protocol}-${this.step}`,
        tailX: 380,
        tailY: nodeY.p3 + 24,
      });

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(f.caption, f.status === "violated");
      if (f.status === "violated" && this.protocol === "3pc") awardBadge("split_brain");
      setPlaybackUI(this.step, frames.length, true);

      $("invariant-panel").innerHTML = renderStatusCard(
        f.status,
        f.status === "violated" ? "Atomicity 原子性击穿" : f.status === "warn" ? "Safety 成立 · Liveness 受阻" : "原子提交进行中",
        f.badge,
        [
          { label: "协议模式", val: this.protocol.toUpperCase(), cls: "blue" },
          { label: "P1 裁决", val: f.parts[0].state.split(" ")[0], cls: f.status === "violated" ? "green" : "" },
          { label: "P2/P3 裁决", val: f.parts[1].state.split(" ")[0], cls: f.status === "violated" ? "red" : "" },
          { label: "工业可用性", val: this.protocol === "2pc" ? "配 Raft 协调者" : "工程界禁用", cls: this.protocol === "2pc" ? "green" : "red" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>原子提交协议切换</span></div>
        <div class="ctrl-group">
          <div class="seg-control">
            <button class="seg-btn ${this.protocol === "2pc" ? "active" : ""}" data-tpc="2pc" type="button">2PC（协调者崩溃阻塞）</button>
            <button class="seg-btn ${this.protocol === "3pc" ? "active danger-active" : ""}" data-tpc="3pc" type="button">3PC（网络分区脑裂）</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="btn-row">
            <button id="tpc-fault" class="action-btn danger" type="button">${this.protocol === "2pc" ? "击杀协调者" : "注入网络分区看脑裂"}</button>
          </div>
        </div>
      `;

      $("controls-panel").querySelectorAll("[data-tpc]").forEach((b) => {
        b.onclick = () => {
          stopPlayback();
          this.protocol = b.dataset.tpc;
          this.step = 0;
          this.render();
        };
      });
      $("tpc-fault").onclick = () => {
        stopPlayback();
        this.step = frames.length - 1;
        this.render();
      };

      $("explainer-panel").innerHTML = renderExplainer(
        "为什么工业界宁可用 2PC+Raft 也不用 3PC？",
        `<p>在异步网络里，<strong>没有任何非阻塞原子提交协议能同时容忍网络分区</strong>（Skeen 1981 经典结论）。3PC 依赖超时自动推向 Commit，这隐含了「同步网络无分区」的脆弱假设。</p>
         <p>Spanner、CockroachDB 与 TiDB 的做法都是保留 2PC 的安全骨架，把协调者状态机放进 Raft/Paxos 复制组消除单点阻塞。</p>`,
        "../12-2pc-3pc-xa/",
        "DIST-12 2PC、3PC 与 XA"
      );
    },
    next() {
      const len = this.getFrames().length;
      if (this.step < len - 1) this.step++;
      else stopPlayback();
      this.render();
    },
    prev() {
      if (this.step > 0) this.step--;
      this.render();
    },
    seek(i) {
      this.step = i;
      this.render();
    },
    reset() {
      stopPlayback();
      this.step = 0;
      this.render();
    },
  };

  /* ========================================================================
     TAB 5: 一致性哈希、虚拟节点与 Jump Hash (DIST-09)
     ======================================================================== */

  const tab4 = {
    algo: "ring", // "mod" | "ring" | "jump"
    nNodes: 6,
    vnodes: 20,
    keySeed: 42,
    prevOwners: null,
    lastMigratedPct: 0,
    keys: [],
    initKeys() {
      const rng = mkRng(`keys-${this.keySeed}`);
      this.keys = [];
      for (let i = 0; i < 600; i++) {
        this.keys.push(Math.floor(rng() * 0xffffffff) >>> 0);
      }
    },
    jumpHash(key, numBuckets) {
      // Exact Google Jump Consistent Hash (64-bit BigInt)
      let k = BigInt(key) * 2862933555777941757n + 1n;
      let b = -1n;
      let j = 0n;
      const nb = BigInt(numBuckets);
      while (j < nb) {
        b = j;
        k = (k * 2862933555777941757n + 1n) & 0xffffffffffffffffn;
        const denom = Number((k >> 33n) + 1n);
        j = BigInt(Math.floor(((Number(b) + 1) * 2147483648) / denom));
      }
      return Number(b);
    },
    assignAll(n, algo, vnodes) {
      if (algo === "mod") {
        return this.keys.map((k) => k % n);
      }
      if (algo === "jump") {
        return this.keys.map((k) => this.jumpHash(k, n));
      }
      // Consistent hashing ring
      const ring = [];
      for (let node = 0; node < n; node++) {
        for (let v = 0; v < vnodes; v++) {
          ring.push({ pos: hashSeed(`N${node}-V${v}`), node });
        }
      }
      ring.sort((a, b) => a.pos - b.pos);
      return this.keys.map((k) => {
        let lo = 0;
        let hi = ring.length - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (ring[mid].pos < k) lo = mid + 1;
          else hi = mid - 1;
        }
        return ring[lo < ring.length ? lo : 0].node;
      });
    },
    changeNodes(delta) {
      const next = Math.max(3, Math.min(12, this.nNodes + delta));
      if (next === this.nNodes) return;
      const before = this.assignAll(this.nNodes, this.algo, this.vnodes);
      this.nNodes = next;
      const after = this.assignAll(this.nNodes, this.algo, this.vnodes);
      let moved = 0;
      for (let i = 0; i < before.length; i++) {
        if (before[i] !== after[i]) moved++;
      }
      this.lastMigratedPct = Math.round((moved / before.length) * 1000) / 10;
      this.render();
    },
    render() {
      if (!this.keys.length) this.initKeys();
      const owners = this.assignAll(this.nNodes, this.algo, this.vnodes);
      const counts = new Array(this.nNodes).fill(0);
      owners.forEach((o) => counts[o]++);
      const mean = this.keys.length / this.nNodes;
      const maxLoad = Math.max(...counts);
      const skew = Math.round((maxLoad / mean) * 100) / 100;

      const palette = ["blue", "green", "amber", "purple", "teal", "red", "slate", "blue", "green", "amber", "purple", "teal"];

      $("stage-title").textContent = "一致性哈希倾斜、虚拟节点与 Jump Hash 实验室";
      $("stage-subtitle").textContent = "点击增删物理节点、拖动虚拟节点数，实时对比迁移雪崩与负载倾斜倍率";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:var(--blue-stroke)">N = ${this.nNodes} 节点 · 600 Keys</span>`;

      const W = 760;
      const H = 400;
      let svg = "";

      // Left: Sketch Hash Ring
      const cx = 195;
      const cy = 205;
      const R = 142;
      svg += sketchCircle(cx, cy, R, { seed: "hr-ring", fill: "var(--paper-bg)", stroke: "var(--ink)", width: 2.2 });
      svg += svgText(cx, cy - 8, this.algo === "mod" ? "hash(k) % N" : this.algo === "jump" ? "Jump Hash" : "Hash Ring", { size: 16, hand: true });
      svg += svgText(cx, cy + 16, `Max/Mean = ${skew}x`, { size: 13, mono: true, fill: skew > 1.45 ? "var(--red-stroke)" : "var(--green-stroke)" });

      // Draw ring ticks (vnodes for ring, or equal sectors for jump/mod)
      if (this.algo === "ring") {
        const showV = Math.min(this.vnodes, 25);
        for (let n = 0; n < this.nNodes; n++) {
          const tone = palette[n % palette.length];
          for (let v = 0; v < showV; v++) {
            const ang = (hashSeed(`N${n}-V${v}`) / 0xffffffff) * 2 * Math.PI - Math.PI / 2;
            const px = cx + R * Math.cos(ang);
            const py = cy + R * Math.sin(ang);
            svg += `<circle cx="${f1(px)}" cy="${f1(py)}" r="${v === 0 ? 7 : 3.5}" fill="${toneVar(tone, "fill")}" stroke="${toneVar(tone, "stroke")}" stroke-width="${v === 0 ? 2 : 1.3}"/>`;
            if (v === 0) {
              svg += svgText(cx + (R + 20) * Math.cos(ang), cy + (R + 20) * Math.sin(ang) + 4, `N${n}`, { size: 11, mono: true, fill: toneVar(tone, "stroke") });
            }
          }
        }
      } else {
        for (let n = 0; n < this.nNodes; n++) {
          const ang = (n / this.nNodes) * 2 * Math.PI - Math.PI / 2;
          const px = cx + R * Math.cos(ang);
          const py = cy + R * Math.sin(ang);
          const tone = palette[n % palette.length];
          svg += sketchCircle(px, py, 13, { seed: `hr-m-${n}`, fill: toneVar(tone, "fill"), stroke: toneVar(tone, "stroke"), width: 2 });
          svg += svgText(px, py + 4, `N${n}`, { size: 10.5, mono: true, fill: toneVar(tone, "text") });
        }
      }

      // Right: Bar chart of per-node key load
      const bx = 390;
      const by = 48;
      const bw = 345;
      const bh = 310;
      svg += sketchRect(bx, by, bw, bh, { seed: "hr-bars", fill: "var(--paper-bg)", stroke: "var(--ink)", shadow: true });
      svg += svgText(bx + bw / 2, by + 24, "各物理节点 Key 负载分布（均值虚线）", { size: 13.5, hand: true });

      const plotL = bx + 38;
      const plotT = by + 44;
      const plotW = bw - 54;
      const plotH = bh - 82;
      const yCap = Math.max(Math.ceil(maxLoad * 1.15), Math.ceil(mean * 1.6));
      const meanY = plotT + plotH - (mean / yCap) * plotH;
      svg += sketchLine(plotL, meanY, plotL + plotW, meanY, { stroke: "var(--amber-stroke)", width: 1.6, dashed: "5 4", single: true });
      svg += svgText(plotL + plotW, plotT - 6, `虚线均值 = ${Math.round(mean)} Keys/节点`, { anchor: "end", size: 10.5, mono: true, fill: "var(--amber-stroke)" });

      const barGap = 6;
      const barW = Math.max(12, (plotW - barGap * (this.nNodes + 1)) / this.nNodes);
      counts.forEach((cnt, i) => {
        const bhVal = (cnt / yCap) * plotH;
        const x = plotL + barGap + i * (barW + barGap);
        const y = plotT + plotH - bhVal;
        const tone = palette[i % palette.length];
        svg += sketchRect(x, y, barW, Math.max(4, bhVal), {
          seed: `hr-b-${i}-${cnt}`,
          fill: toneVar(tone, "fill"),
          stroke: toneVar(tone, "stroke"),
          rx: 4,
          width: 1.7,
        });
        svg += svgText(x + barW / 2, y - 5, String(cnt), { size: 10, mono: true, fill: "var(--ink-soft)" });
        svg += svgText(x + barW / 2, plotT + plotH + 15, `N${i}`, { size: 10.5, mono: true, fill: "var(--ink)" });
      });

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(
        this.lastMigratedPct > 0
          ? `最近一次扩缩容触发 Key 迁移率：${this.lastMigratedPct}%（理论最优下界 ≈ ${(100 / this.nNodes).toFixed(1)}%）。`
          : "点击右侧「+ 扩容 1 节点」或「- 缩容 1 节点」，立即观测取模雪崩 vs 一致性哈希/Jump Hash 的迁移率差距。",
        this.lastMigratedPct > 50 || skew > 1.8
      );
      setPlaybackUI(0, 1, false);

      const statusKind = this.lastMigratedPct > 50 || skew > 1.8 ? "violated" : skew > 1.3 ? "warn" : "ok";
      $("invariant-panel").innerHTML = renderStatusCard(
        statusKind,
        this.lastMigratedPct > 50 ? "取模扩缩容雪崩！" : skew > 1.8 ? "严重数据倾斜！" : "分布与迁移均衡",
        skew > 1.8 ? "SKEWED" : this.lastMigratedPct > 50 ? "STORM" : "BALANCED",
        [
          { label: "Max / Mean 倾斜", val: `${skew}x`, cls: skew > 1.5 ? "red" : "green" },
          { label: "最近迁移比例", val: `${this.lastMigratedPct}%`, cls: this.lastMigratedPct > 40 ? "red" : "green" },
          { label: "物理节点数", val: String(this.nNodes), cls: "blue" },
          { label: "虚拟节点数", val: this.algo === "ring" ? `${this.vnodes}/节点` : "无需", cls: "" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>路由算法与扩缩容</span></div>
        <div class="ctrl-group">
          <div class="seg-control">
            <button class="seg-btn ${this.algo === "mod" ? "active danger-active" : ""}" data-hr-algo="mod" type="button">取模 hash%N</button>
            <button class="seg-btn ${this.algo === "ring" ? "active" : ""}" data-hr-algo="ring" type="button">一致性哈希环</button>
            <button class="seg-btn ${this.algo === "jump" ? "active green-active" : ""}" data-hr-algo="jump" type="button">Jump Hash</button>
          </div>
        </div>
        ${
          this.algo === "ring"
            ? `<div class="ctrl-group">
                 <div class="ctrl-label"><span>每节点虚拟节点数</span><span class="val-pill">${this.vnodes}</span></div>
                 <input id="hr-vnodes" class="range-input" type="range" min="1" max="150" step="1" value="${this.vnodes}"/>
                 <div class="btn-row" style="margin-top:6px">
                   ${[1, 10, 50, 150].map((v) => `<button class="action-btn" data-hr-vp="${v}" type="button">${v} 虚点</button>`).join("")}
                 </div>
               </div>`
            : ""
        }
        <div class="ctrl-group">
          <div class="btn-row">
            <button id="hr-add" class="action-btn primary" type="button">+ 扩容 1 节点</button>
            <button id="hr-del" class="action-btn amber" type="button">- 缩容 1 节点</button>
          </div>
        </div>
      `;

      $("controls-panel").querySelectorAll("[data-hr-algo]").forEach((b) => {
        b.onclick = () => {
          this.algo = b.dataset.hrAlgo;
          this.lastMigratedPct = 0;
          this.render();
        };
      });
      if ($("hr-vnodes")) {
        $("hr-vnodes").oninput = (e) => {
          this.vnodes = Number(e.target.value);
          this.render();
        };
        $("controls-panel").querySelectorAll("[data-hr-vp]").forEach((b) => {
          b.onclick = () => {
            this.vnodes = Number(b.dataset.hrVp);
            this.render();
          };
        });
      }
      $("hr-add").onclick = () => this.changeNodes(1);
      $("hr-del").onclick = () => this.changeNodes(-1);

      $("explainer-panel").innerHTML = renderExplainer(
        "从 91% 取模雪崩到 6 行代码 Jump Hash",
        `<p>把算法切到「取模」再点一次 <strong>+ 扩容 1 节点</strong>，你会看到超过 80%–90% 的 Key 瞬间搬家——这就是缓存穿透雪崩的根源。</p>
         <p>切到「一致性哈希环」并把虚拟节点拉到 <code>1</code>，立即看到倾斜超 2.5 倍；拉到 <code>150</code> 立刻逼近均值。切到「Jump Hash」则零内存直达 <code>1/N</code> 最优迁移，但仅支持尾部编号扩缩容。</p>`,
        "../09-consistent-hashing-sharding/",
        "DIST-09 分片与路由演化"
      );
    },
    next() {},
    prev() {},
    seek() {},
    reset() {
      this.nNodes = 6;
      this.vnodes = 20;
      this.lastMigratedPct = 0;
      this.render();
    },
  };

  /* ========================================================================
     TAB: Lamport 时钟 vs 向量时钟（DIST-01）——并发关系一秒分辨
     ======================================================================== */

  const tabClock = {
    mode: "lamport", // "lamport" | "vector"
    // events on 3 processes; edges = message sends [fromProc,fromIdx,toProc,toIdx]
    procs: ["P1", "P2", "P3"],
    events: [
      ["a", "b", "c"],
      ["d", "e", "f"],
      ["g", "h", "i"],
    ],
    edges: [
      [0, 1, 1, 0], // P1.b -> P2.d
      [1, 1, 2, 1], // P2.e -> P3.h
      [2, 0, 0, 2], // P3.g -> P1.c
    ],
    sel: null, // selected event [proc, idx]

    lamport() {
      const L = this.events.map((r) => r.map(() => 0));
      // fixed-point iterate (messages bump receiver)
      for (let iter = 0; iter < 12; iter++) {
        for (let p = 0; p < 3; p++) {
          for (let i = 0; i < 3; i++) {
            const local = i === 0 ? 1 : L[p][i - 1] + 1;
            let send = 0;
            for (const [fp, fi, tp, ti] of this.edges) {
              if (tp === p && ti === i) send = Math.max(send, L[fp][fi] + 1);
            }
            L[p][i] = Math.max(local, send);
          }
        }
      }
      return L;
    },
    vector() {
      const V = this.events.map((r) => r.map(() => [0, 0, 0]));
      for (let iter = 0; iter < 12; iter++) {
        for (let p = 0; p < 3; p++) {
          for (let i = 0; i < 3; i++) {
            const v = i === 0 ? [0, 0, 0] : V[p][i - 1].slice();
            for (const [fp, fi, tp, ti] of this.edges) {
              if (tp === p && ti === i) {
                const sv = V[fp][fi];
                for (let k = 0; k < 3; k++) v[k] = Math.max(v[k], sv[k]);
              }
            }
            v[p] += 1;
            V[p][i] = v;
          }
        }
      }
      return V;
    },
    happensBefore(a, b, V) {
      // a=[p,i], b=[p,i] -> a->b via vector clock compare
      const va = V[a[0]][a[1]];
      const vb = V[b[0]][b[1]];
      const aLeB = va.every((x, k) => x <= vb[k]) && va.some((x, k) => x < vb[k]);
      const bLeA = vb.every((x, k) => x <= va[k]) && vb.some((x, k) => x < va[k]);
      if (aLeB) return 1;
      if (bLeA) return -1;
      return 0;
    },

    render() {
      const W = 780, H = 430;
      const L = this.lamport();
      const V = this.vector();
      const rowY = [96, 236, 376];
      const colX = [150, 360, 570];
      let svg = "";

      // process lanes
      this.procs.forEach((p, r) => {
        svg += sketchRect(26, rowY[r] - 34, 84, 62, { seed: `clk-lane-${r}`, fill: "var(--paper-card)", stroke: "var(--ink)", shadow: true });
        svg += svgText(68, rowY[r] - 4, p, { size: 16, hand: true, weight: 700 });
        svg += svgText(68, rowY[r] + 14, "进程", { size: 10.5, mono: true, fill: "var(--ink-muted)" });
        svg += sketchLine(120, rowY[r], W - 24, rowY[r], { seed: `clk-line-${r}`, stroke: "var(--paper-border)", width: 1.6 });
      });

      // message arrows
      this.edges.forEach(([fp, fi, tp, ti], ei) => {
        const x1 = colX[fi], y1 = rowY[fp];
        const x2 = colX[ti], y2 = rowY[tp];
        svg += sketchArrow(x1 + 4, y1 - 6, x2 - 4, y2 - 16, {
          seed: `clk-e-${ei}`,
          stroke: "var(--blue-stroke)",
          width: 2.2,
        });
        svg += svgText((x1 + x2) / 2, (y1 + y2) / 2 - 8, "msg", { size: 9.5, mono: true, fill: "var(--blue-stroke)" });
      });

      // events
      const names = this.events;
      const useV = this.mode === "vector";
      for (let p = 0; p < 3; p++) {
        for (let i = 0; i < 3; i++) {
          const x = colX[i], y = rowY[p];
          const isSel = this.sel && this.sel[0] === p && this.sel[1] === i;
          const val = useV ? `[${V[p][i].join(",")}]` : String(L[p][i]);
          svg += sketchCircle(x, y + 6, isSel ? 17 : 14, {
            seed: `clk-n-${p}-${i}`,
            fill: isSel ? "var(--amber-fill)" : "var(--green-fill)",
            stroke: isSel ? "var(--amber-stroke)" : "var(--green-stroke)",
            width: isSel ? 2.8 : 2,
            shadow: true,
          });
          svg += svgText(x, y + 9, names[p][i], { size: 12, weight: 700, fill: "var(--ink)" });
          svg += `<g class="clk-hit" data-clk-ev="${p},${i}" style="cursor:pointer"><circle cx="${x}" cy="${y + 6}" r="22" fill="transparent"/></g>`;
          svg += svgText(x, y + 42, val, { size: 10.5, mono: true, weight: 700, fill: useV ? "var(--purple-stroke)" : "var(--teal-stroke)" });
        }
      }

      // verdict strip
      let verdict = "点任意一个事件，看它的时钟值；用对照组体会标量 vs 向量的差别";
      let vtone = "slate";
      if (this.sel) {
        const [sp, si] = this.sel;
        const ref = [0, 0]; // compare with P1.a
        const target = [sp, si];
        if (target[0] === 0 && target[1] === 0) {
          verdict = `已选 ${names[sp][si]}：它是最早事件，所有事件都 happen-after 它`;
          vtone = "blue";
        } else {
          const rel = this.happensBefore(ref, target, V);
          const lampAmb = L[ref[0]][ref[1]] < L[target[0]][target[1]];
          if (rel === 1) {
            verdict = `a → ${names[sp][si]}（a happen-before 它）：向量时钟各分量全 ≤，能确认因果`;
            vtone = "green";
          } else if (rel === 0) {
            awardBadge("lamport_concur");
            verdict = `a ∥ ${names[sp][si]}（并发！）：Lamport 也显示 ${L[ref[0]][ref[1]]}<${L[target[0]][target[1]]}，但它撒谎了——标量比不出并发，向量才能分辨`;
            vtone = "red";
          }
        }
      }
      svg += `<g><rect x="${W / 2 - 330}" y="${H - 40}" width="660" height="30" rx="8" fill="${toneVar(vtone, "fill")}" stroke="${toneVar(vtone, "stroke")}" stroke-width="2"/>`;
      svg += svgText(W / 2, H - 20, verdict, { size: 11.5, weight: 700, fill: toneVar(vtone, "text") });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(
        this.mode === "lamport"
          ? "Lamport 标量时钟：每条消息把本地计数推高，收信方取 max+1。问题：a<b 不代表 a 导致 b——并发事件也会得到一大一小两个数，标量分辨不出来。"
          : "向量时钟：每个进程带一个三元组，只有「各分量全 ≤」才算 happen-before，否则就是并发——这是 Lamport 给不出的精确因果判定。",
        false
      );
      setPlaybackUI(0, 0, false);
      $("stage-title").textContent = "Lamport 标量时钟 vs 向量时钟：并发关系怎么分辨";
      $("stage-subtitle").textContent = "点击任意事件圆点，与最早的 a 比较；切换标量/向量看同一个事件网络两种读法";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:var(--purple-stroke)">${this.mode === "lamport" ? "标量 L(e)" : "向量 V(e)"}</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        "ok",
        "因果判定能力",
        this.mode === "lamport" ? "有盲区" : "精确",
        [
          { label: "时钟类型", val: this.mode === "lamport" ? "Lamport 标量" : "向量时钟", cls: "blue" },
          { label: "存储开销", val: this.mode === "lamport" ? "O(1) 一个数" : "O(N) 三元组", cls: this.mode === "lamport" ? "green" : "amber" },
          { label: "能识别并发吗", val: this.mode === "lamport" ? "不能（充分不必要）" : "能（充要）", cls: this.mode === "lamport" ? "red" : "green" },
          { label: "消息数", val: String(this.edges.length), cls: "" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>时钟类型切换</span></div>
        <div class="ctrl-group">
          <div class="seg-control">
            <button class="seg-btn ${this.mode === "lamport" ? "active danger-active" : ""}" data-clk-mode="lamport" type="button">Lamport 标量</button>
            <button class="seg-btn ${this.mode === "vector" ? "active green-active" : ""}" data-clk-mode="vector" type="button">向量时钟</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>试一下（自动选中）</span></div>
          <div class="btn-row">
            <button class="action-btn" data-clk-pick="1,1" type="button">选 P2.e（因果）</button>
            <button class="action-btn danger" data-clk-pick="2,0" type="button">选 P3.g（并发陷阱）</button>
          </div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "为什么 Lamport 时钟分辨不出「并发」？",
        `<p>Lamport 1978 年的创举：不靠物理时钟，只用「消息必然在发送后到达」这一条，就能给全事件排出一个<strong>偏序</strong>。但它只保证「a 导致 b ⇒ L(a)&lt;L(b)」，反过来不成立——两个并发事件也会被标量强行排出大小，这就是盲区。</p>
         <ul>
           <li><strong>向量时钟</strong>给每个进程记一份「我所知道的各进程最新进度」，只有分量全面小于才算因果在前，否则如实报「并发」——充分且必要。</li>
           <li><strong>代价</strong>：标量 O(1)、向量 O(N)。Dynamo 用向量时钟做版本冲突检测，就是看中它能如实报并发（冲突），交给应用层去合并。</li>
         </ul>`,
        "../01-time-and-order/",
        "DIST-01 时间、偏序与因果"
      );

      $("controls-panel").querySelectorAll("[data-clk-mode]").forEach((b) => {
        b.onclick = () => { this.mode = b.dataset.clkMode; this.render(); };
      });
      $("controls-panel").querySelectorAll("[data-clk-pick]").forEach((b) => {
        b.onclick = () => { this.sel = b.dataset.clkPick.split(",").map(Number); this.render(); };
      });
      $("stage-host").querySelectorAll("[data-clk-ev]").forEach((g) => {
        g.onclick = () => { this.sel = g.dataset.clkEv.split(",").map(Number); this.render(); };
      });
    },
    next() {}, prev() {}, seek() {},
    reset() { stopPlayback(); this.sel = null; this.render(); },
  };

  /* ========================================================================
     TAB: FLP / CAP / PACELC 三角（DIST-03）——分区来时必塌一个
     ======================================================================== */

  const tabCap = {
    pick: ["C", "A"], // two of C/A/P chosen
    partitionOn: false,

    has(x) { return this.pick.includes(x); },
    viable() {
      // If a partition actually happens, you cannot hold both C and A.
      if (this.partitionOn && this.has("C") && this.has("A")) return false;
      return true;
    },

    render() {
      const W = 780, H = 430;
      const cx = W / 2, cy = 210;
      const verts = { C: { x: cx, y: cy - 150 }, A: { x: cx - 210, y: cy + 122 }, P: { x: cx + 210, y: cy + 122 } };
      let svg = "";

      // triangle edges
      const edges = [["C", "A"], ["A", "P"], ["P", "C"]];
      edges.forEach(([a, b]) => {
        svg += sketchLine(verts[a].x, verts[a].y, verts[b].x, verts[b].y, { seed: `cap-e-${a}${b}`, stroke: "var(--paper-border)", width: 2 });
      });

      // partition storm overlay
      if (this.partitionOn) {
        svg += sketchZigzag(verts.A.x + 40, verts.A.y - 60, verts.P.x - 40, verts.P.y - 60, { stroke: "var(--red-stroke)", width: 3.2 });
        svg += svgText(cx, cy + 128, "⚡ 网络分区发生：左右两半失联", { size: 13, weight: 700, fill: "var(--red-stroke)" });
      }

      const meta = {
        C: { name: "一致性 C", desc: "读总能读到最新写", tone: "blue" },
        A: { name: "可用性 A", desc: "每个请求都有响应", tone: "green" },
        P: { name: "分区容错 P", desc: "网络断也照样转", tone: "amber" },
      };
      for (const k of ["C", "A", "P"]) {
        const v = verts[k];
        const chosen = this.has(k);
        const m = meta[k];
        const broken = this.partitionOn && chosen && this.has("C") && this.has("A") && (k === "C" || k === "A");
        const tone = broken ? "red" : chosen ? m.tone : "slate";
        svg += sketchCircle(v.x, v.y, 52, {
          seed: `cap-v-${k}`,
          fill: toneVar(tone, "fill"),
          stroke: toneVar(tone, "stroke"),
          width: chosen ? 3 : 2,
          dashed: !chosen,
          shadow: chosen && !broken,
        });
        if (broken) {
          svg += sketchLine(v.x - 30, v.y - 30, v.x + 30, v.y + 30, { stroke: "var(--red-stroke)", width: 3, single: true });
          svg += sketchLine(v.x + 30, v.y - 30, v.x - 30, v.y + 30, { stroke: "var(--red-stroke)", width: 3, single: true });
        }
        svg += svgText(v.x, v.y + 2, k, { size: 26, hand: true, weight: 800, fill: toneVar(tone, "text") });
        svg += svgText(v.x, v.y + 26, m.name, { size: 11, weight: 700, fill: "var(--ink-muted)" });
        svg += `<g class="cap-hit" data-cap-pick="${k}" style="cursor:pointer"><circle cx="${v.x}" cy="${v.y}" r="56" fill="transparent"/></g>`;
      }

      const ok = this.viable();
      const verdict = !this.partitionOn
        ? `平时三者可以都要（${this.pick.join(" + ")}）—— 点「⚡ 注入分区」看真相`
        : ok
        ? "分区下你守住了所选——但你放弃的那个，正是 CAP 逼你割舍的"
        : "矛盾！分区已发生，C 和 A 不可兼得，必须塌掉一个";
      const vtone = !this.partitionOn ? "slate" : ok ? "green" : "red";
      if (this.partitionOn && !ok) awardBadge("cap_break");
      svg += `<g><rect x="${cx - 320}" y="${H - 40}" width="640" height="30" rx="8" fill="${toneVar(vtone, "fill")}" stroke="${toneVar(vtone, "stroke")}" stroke-width="2"/>`;
      svg += svgText(cx, H - 20, verdict, { size: 11.5, weight: 700, fill: toneVar(vtone, "text") });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(
        this.partitionOn
          ? "分区一旦真发生：要么拒绝写入保住一致（选 CP，牺牲可用），要么接受两半各写各的保住可用（选 AP，牺牲一致）。CAP 说的不是「平时只能三选二」，而是「分区时 C 和 A 必须让路一个」。"
          : "没分区时 CAP 不约束你——真正的考题是断网那一刻。先点两个顶点选定立场，再注入分区。",
        this.partitionOn && !ok
      );
      setPlaybackUI(0, 0, false);
      $("stage-title").textContent = "CAP / PACELC：分区那一刻，必须塌掉一个";
      $("stage-subtitle").textContent = "点两个顶点选定「要哪两个」，再注入网络分区看能不能守住";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${ok ? "var(--green-stroke)" : "var(--red-stroke)"}">${this.partitionOn ? "分区中" : "无分区"}</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        !this.partitionOn ? "ok" : ok ? "ok" : "violated",
        "所选组合在分区下是否成立",
        !this.partitionOn ? "未考" : ok ? "守得住" : "自相矛盾",
        [
          { label: "你选了", val: this.pick.join(" + ") || "（未选）", cls: "blue" },
          { label: "是否分区", val: this.partitionOn ? "是" : "否", cls: this.partitionOn ? "red" : "green" },
          { label: "现实归类", val: this.has("P") ? (this.has("C") ? "CP 系统（如 etcd/ZK）" : "AP 系统（如 Cassandra）") : "单机 CA（不允许分区）", cls: "amber" },
          { label: "PACELC 追问", val: "无分区时： latency vs consistency", cls: "" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>CAP 三角交互</span></div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>操作：点三角上的字母选/取消两个</span></div>
          <div class="btn-row">
            <button class="action-btn ${this.partitionOn ? "danger" : ""}" data-cap-storm="1" type="button">${this.partitionOn ? "恢复网络" : "⚡ 注入网络分区"}</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>两种经典立场</span></div>
          <div class="btn-row">
            <button class="action-btn" data-cap-preset="CP" type="button">选 CP（保一致）</button>
            <button class="action-btn" data-cap-preset="AP" type="button">选 AP（保可用）</button>
          </div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "CAP 最常见的误读：不是「三选二」",
        `<p>Brewer 的原意常被简化错。CAP 不是说系统平时只能占两样，而是说<strong>当网络分区真的发生时</strong>，一致性（C）和可用性（A）你保不住两个，必须选一个牺牲。</p>
         <ul>
           <li><strong>CP</strong>：宁可不可用也不给旧数据——etcd、ZooKeeper、Spanner。分区时少数派直接拒绝服务。</li>
           <li><strong>AP</strong>：宁可数据暂时不一致也不拒服务——Cassandra、Dynamo、DNS。恢复后再对账合并。</li>
           <li><strong>PACELC 更诚实</strong>：没分区时（Else），还要在延迟（L）和一致（C）之间再做一次权衡。这就是「平时快 but 弱一致，分区来选一个让路」的完整版。</li>
         </ul>`,
        "../03-flp-cap-pacelc/",
        "DIST-03 FLP、CAP 与 PACELC"
      );

      $("controls-panel").querySelector("[data-cap-storm]").onclick = () => {
        this.partitionOn = !this.partitionOn;
        this.render();
      };
      $("controls-panel").querySelectorAll("[data-cap-preset]").forEach((b) => {
        b.onclick = () => { this.pick = b.dataset.capPreset.split(""); this.render(); };
      });
      $("stage-host").querySelectorAll("[data-cap-pick]").forEach((g) => {
        g.onclick = () => {
          const k = g.dataset.capPick;
          if (this.has(k)) this.pick = this.pick.filter((x) => x !== k);
          else { this.pick.push(k); if (this.pick.length > 2) this.pick.shift(); }
          this.render();
        };
      });
    },
    next() {}, prev() {}, seek() {},
    reset() { stopPlayback(); this.pick = ["C", "A"]; this.partitionOn = false; this.render(); },
  };

  /* ========================================================================
     TAB: Dynamo NWR / Sloppy Quorum（DIST-10）——W+R>N 才读到你写的
     ======================================================================== */

  const tabNwr = {
    N: 3, W: 2, R: 2,
    fly: false, // trigger a write+read demo

    nodes() {
      // deterministic: replicas = first N; write goes to first W, read from first R
      const all = ["A", "B", "C", "D", "E"];
      return { replicas: all.slice(0, this.N), written: all.slice(0, this.W), read: all.slice(0, this.R) };
    },
    overlap() {
      const { written, read } = this.nodes();
      return written.some((n) => read.includes(n));
    },
    consistent() {
      return this.W + this.R > this.N && this.overlap();
    },

    render() {
      const W = 780, H = 430;
      const { replicas, written, read } = this.nodes();
      const ok = this.consistent();
      let svg = "";

      // Client + cluster
      svg += sketchRect(36, 180, 110, 70, { seed: "nwr-cli", fill: "var(--paper-card)", stroke: "var(--ink)", shadow: true });
      svg += svgText(91, 208, "客户端", { size: 14, hand: true, weight: 700 });
      svg += svgText(91, 230, "写 W / 读 R", { size: 10.5, mono: true, fill: "var(--ink-muted)" });

      const nodeY = 90;
      const spacing = 118;
      replicas.forEach((n, i) => {
        const x = 300 + i * spacing;
        const isW = written.includes(n);
        const isR = read.includes(n);
        const both = isW && isR;
        const tone = both ? "amber" : isW ? "green" : isR ? "blue" : "slate";
        svg += sketchCircle(x, nodeY + 80, 34, {
          seed: `nwr-n-${n}`,
          fill: toneVar(tone, "fill"),
          stroke: toneVar(tone, "stroke"),
          width: isW || isR ? 2.8 : 2,
          dashed: !isW && !isR,
          shadow: isW || isR,
        });
        svg += svgText(x, nodeY + 84, n, { size: 15, weight: 700, fill: "var(--ink)" });
        const tag = both ? "写+读 ✓" : isW ? "写入副本" : isR ? "读取副本" : "未参与";
        svg += svgText(x, nodeY + 132, tag, { size: 10.5, mono: true, fill: both ? "var(--amber-stroke)" : "var(--ink-muted)" });
        // arrows
        if (isW) svg += sketchArrow(146, 200, x - 24, nodeY + 84, { seed: `nwr-w-${n}`, stroke: "var(--green-stroke)", width: 2, dashed: !this.fly });
        if (isR) svg += sketchArrow(x - 4, nodeY + 116, 146, 236, { seed: `nwr-r-${n}`, stroke: "var(--blue-stroke)", width: 2, dashed: !this.fly });
      });

      // overlap verdict
      const ov = this.overlap();
      const verdict = ok
        ? `✓ W+R=${this.W}+${this.R}=${this.W + this.R} > N=${this.N}，写读副本必相交（交于 ${written.filter((n) => read.includes(n)).join(",") || "—"}），读到你刚写的`
        : ov
        ? `⚠ 凑巧相交了，但 W+R=${this.W + this.R} ≤ N=${this.N} 不保证——下次可能就错过`
        : `✗ W+R=${this.W}+${this.R}=${this.W + this.R} ≤ N=${this.N}，写副本和读副本完全错开，读到旧值！`;
      const vtone = ok ? "green" : ov ? "amber" : "red";
      if (!ov && !ok) awardBadge("nwr_stale");
      svg += `<g><rect x="${W / 2 - 350}" y="${H - 46}" width="700" height="34" rx="9" fill="${toneVar(vtone, "fill")}" stroke="${toneVar(vtone, "stroke")}" stroke-width="2.2"/>`;
      svg += svgText(W / 2, H - 24, verdict, { size: 12, weight: 700, fill: toneVar(vtone, "text") });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(
        ok
          ? "写入绿色副本、读取蓝色副本，二者有交集（琥珀色）。只要交集里有一台拿到最新写，读就能把它带回来——这就是「W+R>N 保证读到你写的」。"
          : "把 W 或 R 调小，绿色写副本和蓝色读副本完全错开——客户端读到的是没包含最新写的那批，读到旧值。",
        !ok
      );
      setPlaybackUI(0, 0, false);
      $("stage-title").textContent = "Dynamo NWR 与 Sloppy Quorum：W+R>N 才读到你写的";
      $("stage-subtitle").textContent = "拖 N/W/R 三个滑块，看写副本与读副本是否相交——相交才有一致";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${ok ? "var(--green-stroke)" : "var(--red-stroke)"}">W+R ${this.W + this.R} ${this.W + this.R > this.N ? ">" : "≤"} N</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        ok ? "ok" : "violated",
        "读后写一致性（Read-your-writes）",
        ok ? "成立" : "不保证",
        [
          { label: "N（副本总数）", val: String(this.N), cls: "blue" },
          { label: "W（写成功数）", val: String(this.W), cls: "green" },
          { label: "R（读成功数）", val: String(this.R), cls: "purple" },
          { label: "W+R vs N", val: `${this.W + this.R} ${this.W + this.R > this.N ? ">" : "≤"} ${this.N}`, cls: ok ? "green" : "red" },
        ]
      );

      const sld = (key, min, max, val, tone) => `
        <div class="ctrl-group">
          <div class="ctrl-label"><span>${key} = <strong>${val}</strong></span></div>
          <input class="ctrl-slider" type="range" min="${min}" max="${max}" step="1" value="${val}" data-nwr="${key}" />
        </div>`;
      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>NWR 滑块</span></div>
        ${sld("N", 3, 5, this.N)}
        ${sld("W", 1, this.N, this.W)}
        ${sld("R", 1, this.N, this.R)}
        <div class="ctrl-group">
          <div class="ctrl-label"><span>经典配置</span></div>
          <div class="btn-row">
            <button class="action-btn" data-nwr-preset="3,2,2" type="button">均衡 3/2/2</button>
            <button class="action-btn" data-nwr-preset="3,3,1" type="button">快读 3/3/1</button>
            <button class="action-btn danger" data-nwr-preset="3,1,1" type="button">极速 3/1/1(丢)</button>
          </div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "为什么 W+R>N 就能读到你写的？",
        `<p>Dynamo 系无主存储没有主节点裁决写入顺序，它把一份数据同时写到 N 台，写 W 台才算成功，读 R 台再投票。数学上，两个大小分别为 W 和 R 的子集，在 N 个节点的集合里<strong>只要 W+R&gt;N，交集必非空</strong>——交集那一台就握着最新版本向量时钟。</p>
         <ul>
           <li><strong>3/2/2 经典盘</strong>：读写都要 2 台，容忍 1 台宕机，且 2+2&gt;3 一定相交。</li>
           <li><strong>Sloppy Quorum</strong>：真正那 N 台挂了，先写到别的「代管」节点顶上，等正主回来再移交（Hinted Handoff）——可用性拉满，但一致性窗口更大。</li>
           <li><strong>代价</strong>：W+R≤N 时（比如 3/1/1 极速档）读写可能完全错开，读到陈旧数据——这是用一致换延迟的显式开关。</li>
         </ul>`,
        "../10-dynamo-quorum-anti-entropy/",
        "DIST-10 Dynamo、Merkle Tree 与 Sloppy Quorum"
      );

      $("controls-panel").querySelectorAll("[data-nwr]").forEach((s) => {
        s.oninput = (e) => {
          const k = e.target.dataset.nwr;
          this[k] = Number(e.target.value);
          if (this.W > this.N) this.W = this.N;
          if (this.R > this.N) this.R = this.N;
          this.render();
        };
      });
      $("controls-panel").querySelectorAll("[data-nwr-preset]").forEach((b) => {
        b.onclick = () => {
          const [n, w, r] = b.dataset.nwrPreset.split(",").map(Number);
          this.N = n; this.W = w; this.R = r; this.render();
        };
      });
    },
    next() {}, prev() {}, seek() {},
    reset() { stopPlayback(); this.N = 3; this.W = 2; this.R = 2; this.render(); },
  };

  /* ========================================================================
     TAB: Paxos 两阶段（DIST-04）——和 Raft 对照着看
     ======================================================================== */

  const tabPaxos = {
    step: 0,
    scenario: "smooth", // "smooth" | "duel"
    getFrames() {
      const smooth = [
        {
          tag: "① Prepare：提议者把提案号 n=1 广播给 Acceptors",
          phase: "prepare",
          n: 1, promised: 0, accepted: 0, decided: false,
          caption: "提议者 P 选一个唯一递增提案号 n=1，向 5 个 Acceptor 广播 Prepare(1)：『凡是编号 <1 的提案你们都别理，>=1 的请先承诺』（阶段一）。",
          note: "Prepare 不携带值，只 lock 一个编号——先把比它小的旧提案全部作废。",
        },
        {
          tag: "② Promise：多数派（3/5）承诺不再接受更小编号",
          phase: "promise",
          n: 1, promised: 3, accepted: 0, decided: false,
          caption: "A1/A2/A3 回复 Promise(1)：『我承诺不再接受任何编号 <1 的提案』。拿到多数派承诺，P 才能进入阶段二；少数派 A4/A5 暂时不影响。",
          note: "多数派是 Paxos 的安全根基：任意两个多数派必相交，后一个 Prepare 一定能「撞见」前一个已接受的值。",
        },
        {
          tag: "③ Accept：提议者发 Accept(1, v=X) 请多数派落盘",
          phase: "accept",
          n: 1, promised: 3, accepted: 3, decided: false,
          caption: "P 携带值 v=X 发 Accept(1,X)。A1/A2/A3 检查自己没承诺过更大编号，于是把 (1,X) 落盘（Accepted）。",
          note: "值 X 其实是「自由的」：因为阶段一没有 Acceptor 报告它已接受过别的值，提议者可以提任意值。",
        },
        {
          tag: "④ Learn：多数派落盘即「被选定 (Chosen)」，值 X 达成一致",
          phase: "learn",
          n: 1, promised: 3, accepted: 3, decided: true,
          caption: "当 (1,X) 被多数派接受，X 就被「选定」。此后任何 Prepare(2) 的提议者都会从多数派那里撞见 X，被迫沿用 X——共识永久锁定。",
          note: "这就是 Paxos 的核心：一次多数派写穿透，值就不可再变，后续只是不断「确认并沿用」。",
        },
      ];
      const duel = [
        smooth[0],
        {
          tag: "② 决斗！另一个提议者 Q 用更大编号 n=2 同时 Prepare",
          phase: "prepare",
          n: 1, n2: 2, promised: 2, accepted: 0, decided: false, duel: true,
          caption: "P 拿到 n=1 的多数派前，Q 用 n=2 抢先 Prepare。Acceptor 遇见更大编号，立刻撕毁对 n=1 的承诺，改承诺 n=2。",
          note: "Paxos 允许「抢占」：更大编号永远赢。这保证活性有希望，却也埋下活锁——两人轮流用更大编号互相打断（决斗问题）。",
        },
        {
          tag: "③ 活锁风险：P 再用 n=3 抢回，Q 用 n=4 再抢……谁也落不了盘",
          phase: "accept",
          n: 3, n2: 4, promised: 2, accepted: 0, decided: false, duel: true, livelock: true,
          caption: "P/Q 不断抬高编号互相打断，阶段二永远走不完整，值始终无法被选定——这就是让 Paxos 工程上头疼的活锁。",
          note: "Multi-Paxos 的解法：选一个稳定的主（Leader）独占提案权，把两次网络往返合并成一次，顺便消灭决斗——Raft 正是把「稳定唯一主」做成了协议的第一公民。",
        },
        {
          tag: "④ 破局：只留一个稳定主发号施令 → 退化为顺滑的 Multi-Paxos（≈Raft）",
          phase: "learn",
          n: 5, promised: 5, accepted: 5, decided: true, duel: true,
          caption: "一旦只让 Q 当稳定主，后续提案号单调递增、无抢占，第一轮就多数派落盘选定——这正是 Multi-Paxos，思想上已经逼近 Raft 的「单主 + 任期 + 日志复制」。",
          note: "对照 Raft：Raft 用任期（Term）当提案号、用 Leader 唯一性消灭决斗、用日志匹配保证各副本前缀一致——把 Paxos 里「谁都能提案」的自由换成了「人能懂、能写对」。",
        },
      ];
      return this.scenario === "duel" ? duel : smooth;
    },

    render() {
      const frames = this.getFrames();
      this.step = Math.max(0, Math.min(this.step, frames.length - 1));
      const f = frames[this.step];
      const W = 780, H = 430;
      let svg = "";

      // proposer box
      const proposerX = 120, proposerY = 210;
      const props = f.duel ? [["P", f.n, "blue"], ["Q", f.n2 || 2, "red"]] : [["P", f.n, "blue"]];
      props.forEach(([nm, nn, tone], pi) => {
        const py = proposerY - (props.length - 1) * 40 + pi * 80;
        svg += sketchRect(46, py - 34, 148, 68, { seed: `px-p-${nm}`, fill: toneVar(tone, "fill"), stroke: toneVar(tone, "stroke"), width: 2.2, shadow: true });
        svg += svgText(120, py - 6, `提议者 ${nm}`, { size: 13.5, hand: true, weight: 700, fill: toneVar(tone, "text") });
        svg += svgText(120, py + 16, `提案号 n=${nn}`, { size: 11.5, mono: true, fill: "var(--ink-muted)" });
      });

      // acceptors
      const accX = 470;
      const accNames = ["A1", "A2", "A3", "A4", "A5"];
      const promisedSet = f.promised >= 3 ? 3 : f.promised;
      accNames.forEach((nm, i) => {
        const y = 60 + i * 74;
        const inQuorum = i < 3;
        const accepted = f.accepted >= 3 && inQuorum && (f.phase === "accept" || f.phase === "learn");
        const promised = inQuorum && f.promised >= 3 && f.phase !== "prepare";
        const tone = accepted || f.decided ? "green" : promised ? "amber" : "slate";
        svg += sketchCircle(accX + (i % 2) * 150 + (i >= 3 ? 75 : 0), y + 24, 26, {
          seed: `px-a-${nm}`,
          fill: toneVar(tone, "fill"),
          stroke: toneVar(tone, "stroke"),
          width: 2,
          dashed: !inQuorum,
          shadow: inQuorum,
        });
        const ax = accX + (i % 2) * 150 + (i >= 3 ? 75 : 0);
        svg += svgText(ax, y + 28, nm, { size: 12.5, weight: 700, fill: "var(--ink)" });
        const st = f.decided && inQuorum ? "Chosen" : accepted ? "Accepted" : promised ? "Promised" : inQuorum ? "Idle" : "旁观者";
        svg += svgText(ax, y + 62, st, { size: 9.5, mono: true, fill: accepted || f.decided ? "var(--green-stroke)" : "var(--ink-muted)" });
      });

      // phase arrows from proposer group to first acceptor area
      const arrowColor = f.phase === "prepare" ? "blue" : f.phase === "accept" || f.phase === "learn" ? "green" : "amber";
      svg += sketchArrow(200, proposerY, 446, 120, { seed: "px-flow", stroke: toneVar(arrowColor, "stroke"), width: 2.4, head: 11 });
      svg += svgText(320, 148, f.phase === "prepare" ? `Prepare(${f.n})` : f.phase === "promise" ? "Promise ✓" : f.phase === "accept" ? `Accept(${f.n}, X)` : "Chosen ✓", {
        size: 12, mono: true, weight: 700, fill: toneVar(arrowColor, "stroke"),
      });

      // verdict
      const vtone = f.livelock ? "red" : f.decided ? "green" : "slate";
      if (f.livelock) awardBadge("paxos_livelock");
      const verdict = f.livelock ? "⚠ 活锁：两个提议者互相打断，值永远定不下来" : f.decided ? "✓ 多数派落盘，值被永久选定" : "按播放键看两阶段怎么走";
      svg += `<g><rect x="${W / 2 - 320}" y="${H - 40}" width="640" height="30" rx="8" fill="${toneVar(vtone, "fill")}" stroke="${toneVar(vtone, "stroke")}" stroke-width="2"/>`;
      svg += svgText(W / 2, H - 20, verdict, { size: 12, weight: 700, fill: toneVar(vtone, "text") });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(f.caption, !!f.livelock);
      setPlaybackUI(this.step, frames.length, true);
      $("stage-title").textContent = this.scenario === "duel" ? "Paxos 决斗与活锁 → 为什么需要稳定主" : "Paxos 两阶段：Prepare / Promise / Accept / Learn";
      $("stage-subtitle").textContent = this.scenario === "duel" ? "看提议者互相打断如何造成活锁，以及 Multi-Paxos/Raft 怎么破" : "多数派如何一步步把一个值「永久锁定」";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${f.decided ? "var(--green-stroke)" : "var(--blue-stroke)"}">${esc(f.tag.split("：")[0])}</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        f.livelock ? "violated" : f.decided ? "ok" : "warn",
        f.livelock ? "活锁（Liveness 受损）" : f.decided ? "值已选定（Consensus 达成）" : "共识进行中",
        f.livelock ? "LIVELOCK" : f.decided ? "CHOSEN" : "IN PROGRESS",
        [
          { label: "阶段", val: f.phase.charAt(0).toUpperCase() + f.phase.slice(1), cls: "blue" },
          { label: "提案号", val: f.duel ? `${f.n} vs ${f.n2 || "-"}` : `n=${f.n}`, cls: "amber" },
          { label: "多数派", val: "3/5", cls: "" },
          { label: "和 Raft 对照", val: this.scenario === "duel" ? "Raft 单主消灭决斗" : "Raft ≈ 顺畅 Multi-Paxos", cls: "green" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>场景切换</span></div>
        <div class="ctrl-group">
          <div class="seg-control">
            <button class="seg-btn ${this.scenario === "smooth" ? "active green-active" : ""}" data-px-sc="smooth" type="button">顺畅两阶段</button>
            <button class="seg-btn ${this.scenario === "duel" ? "active danger-active" : ""}" data-px-sc="duel" type="button">决斗与活锁</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>快速跳转</span></div>
          <div class="btn-row">
            <button class="action-btn" data-px-jump="1" type="button">阶段一 Promise</button>
            <button class="action-btn" data-px-jump="3" type="button">值被选定</button>
          </div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "Paxos 为什么难、Raft 又简化了什么？",
        `<p>${esc(f.note)}</p>
         <ul>
           <li><strong>Paxos 的自由也是它的坑</strong>：任何节点都能随时提案、任何值都可能被改提，编号可跳跃——理论上极简，工程上却难懂难写对（决斗/活锁、多值纠缠）。</li>
           <li><strong>Multi-Paxos</strong> 先选一个稳定主，把 Prepare 合并、让提案号单调，消灭了决斗；但它仍没规定「各副本日志长什么样」。</li>
           <li><strong>Raft 补上最后一块</strong>：把「稳定唯一主 + 任期提案号 + 日志前缀匹配」打包成协议本体，换来可理解性与工业可写对性——代价是更强的单主假设。</li>
         </ul>`,
        "../04-paxos-origins/",
        "DIST-04 Paxos 的九年漂流"
      );

      $("controls-panel").querySelectorAll("[data-px-sc]").forEach((b) => {
        b.onclick = () => { stopPlayback(); this.scenario = b.dataset.pxSc; this.step = 0; this.render(); };
      });
      $("controls-panel").querySelectorAll("[data-px-jump]").forEach((b) => {
        b.onclick = () => { stopPlayback(); this.step = Number(b.dataset.pxJump); this.render(); };
      });
    },
    next() { const len = this.getFrames().length; if (this.step < len - 1) this.step++; else stopPlayback(); this.render(); },
    prev() { if (this.step > 0) this.step--; this.render(); },
    seek(i) { this.step = i; this.render(); },
    reset() { stopPlayback(); this.step = 0; this.render(); },
  };

  /* ========================================================================
     TAB: Gossip 感染扩散 / SWIM（DIST-15）——谣言几轮传遍集群
     ======================================================================== */

  const tabGossip = {
    N: 16,
    fanout: 2,
    round: 0,
    infected: null, // Set of node indices
    rumoring: false,
    swimDead: -1, // node idx killed in SWIM probe demo
    swimDetected: false,

    nodesPos() {
      const arr = [];
      const cx = 250, cy = 220, R = 150;
      for (let i = 0; i < this.N; i++) {
        const ang = -Math.PI / 2 + (i * 2 * Math.PI) / this.N;
        arr.push({ x: cx + R * Math.cos(ang), y: cy + R * Math.sin(ang) });
      }
      return arr;
    },
    init() {
      this.infected = new Set([0]);
      this.round = 0;
      this.swimDetected = false;
    },
    spreadRound() {
      // Each infected gossips to `fanout` random peers (deterministic via mkRng)
      const rng = mkRng(`g-${this.round}-${this.N}-${this.fanout}`);
      const newly = new Set(this.infected);
      for (const src of this.infected) {
        for (let k = 0; k < this.fanout; k++) {
          const dst = Math.floor(rng() * this.N);
          newly.add(dst);
        }
      }
      this.infected = newly;
      this.round++;
    },
    roundsToFull() {
      return Math.ceil(Math.log2(this.N) * 1.6);
    },

    render() {
      if (!this.infected) this.init();
      const W = 780, H = 430;
      const pos = this.nodesPos();
      const done = this.infected.size >= this.N;
      if (done) awardBadge("gossip_full");
      let svg = "";

      // cluster ring
      pos.forEach((p, i) => {
        const inf = this.infected.has(i);
        const dead = this.swimDead === i;
        const tone = dead ? "slate" : inf ? "red" : "green";
        svg += sketchCircle(p.x, p.y, 16, {
          seed: `g-n-${i}`,
          fill: toneVar(tone, "fill"),
          stroke: toneVar(tone, "stroke"),
          width: inf ? 2.4 : 2,
          dashed: dead,
          shadow: !dead,
        });
        if (dead) {
          svg += sketchLine(p.x - 10, p.y - 10, p.x + 10, p.y + 10, { stroke: "var(--red-stroke)", width: 2.4, single: true });
          svg += sketchLine(p.x + 10, p.y - 10, p.x - 10, p.y + 10, { stroke: "var(--red-stroke)", width: 2.4, single: true });
        }
        svg += svgText(p.x, p.y + 4, String(i), { size: 10, mono: true, weight: 700, fill: inf ? "var(--red-text)" : "var(--ink)" });
      });

      // a few gossip links this round (deterministic illustration)
      const rngL = mkRng(`gl-${this.round}-${this.N}`);
      for (let k = 0; k < 6; k++) {
        const a = Math.floor(rngL() * this.N);
        const b = Math.floor(rngL() * this.N);
        if (a !== b) {
          svg += sketchArrow(pos[a].x, pos[a].y, pos[b].x, pos[b].y, { seed: `g-l-${this.round}-${k}`, stroke: "var(--paper-border)", width: 1.2, dashed: "3 3" });
        }
      }

      // right panel: explanation of SWIM probe
      svg += sketchRect(486, 60, 268, 320, { seed: "g-panel", fill: "var(--paper-card)", stroke: "var(--ink)", shadow: true });
      svg += svgText(504, 92, "SWIM 故障检测（右栏）", { anchor: "start", size: 13.5, hand: true, weight: 700 });
      const swimLines = this.swimDead >= 0
        ? this.swimDetected
        ? [`已隔离节点 ${this.swimDead}`, "间接 ping-req 绕过闪断", "Phi 怀疑度越过阈值", "→ 判定失败并 Gossip 广播"]
        : [`节点 ${this.swimDead} 无响应…`, "直接 ping 超时", "→ 转请伙伴节点间接 ping-req", "（避免不对称网络误判）"]
        : ["每周期随机 ping 1 个目标", "失败→间接 ping-req", "靠捎带(piggyback)传八卦", "点击「击杀一个节点」演示"];
      swimLines.forEach((ln, i) => {
        svg += svgText(504, 122 + i * 30, ln, { anchor: "start", size: 11, fill: i === swimLines.length - 1 && this.swimDetected ? "var(--red-stroke)" : "var(--ink-muted)" });
      });
      // Phi meter
      svg += svgText(504, 122 + swimLines.length * 30 + 8, "Phi 怀疑度", { anchor: "start", size: 11, mono: true, fill: "var(--ink-muted)" });
      const phiW = 190;
      const phiFill = this.swimDead < 0 ? 30 : this.swimDetected ? 180 : 95;
      svg += sketchRect(504, 122 + swimLines.length * 30 + 16, phiW, 16, { seed: "g-phi-bg", fill: "var(--paper-panel)", stroke: "var(--paper-border)", rx: 5 });
      svg += sketchRect(504, 122 + swimLines.length * 30 + 16, phiFill, 16, { seed: "g-phi-fg", fill: this.swimDetected ? "var(--red-fill)" : "var(--amber-fill)", stroke: this.swimDetected ? "var(--red-stroke)" : "var(--amber-stroke)", rx: 5 });
      svg += svgText(504 + phiW + 16, 122 + swimLines.length * 30 + 29, this.swimDetected ? "φ 超阈" : "φ", { anchor: "start", size: 10, mono: true, fill: "var(--ink-muted)" });

      // verdict
      const pct = Math.round((this.infected.size / this.N) * 100);
      const verdict = done
        ? `✓ 第 ${this.round} 轮全员感染（≈O(log N) 轮覆盖 ${this.N} 节点）`
        : `第 ${this.round} 轮：已感染 ${this.infected.size}/${this.N}（${pct}%）—— 点「扩散一轮」`;
      const vtone = done ? "green" : "slate";
      svg += `<g><rect x="${W / 2 - 320}" y="${H - 40}" width="640" height="30" rx="8" fill="${toneVar(vtone, "fill")}" stroke="${toneVar(vtone, "stroke")}" stroke-width="2"/>`;
      svg += svgText(W / 2, H - 20, verdict, { size: 11.5, weight: 700, fill: toneVar(vtone, "text") });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(
        this.swimDead >= 0
          ? "SWIM 把『探活』和『传八卦』拆开：每周期只随机 ping 一个目标，失败就委托几个伙伴间接 ping-req 再确认，靠消息捎带免广播风暴；Phi Accrual 把『非死即活』变成连续怀疑度，抖动期不死杀健康节点。"
          : "Gossip 像传染病：一个知情者每轮向固定扇出的随机同伴散布，感染数指数增长，O(log N) 轮就覆盖全网；右栏是配套的 SWIM 故障检测器。",
        false
      );
      setPlaybackUI(0, 0, false);
      $("stage-title").textContent = "Gossip 谣言传播 + SWIM 成员故障检测";
      $("stage-subtitle").textContent = "左：红点=已感染节点，点「扩散一轮」看指数覆盖；右：SWIM 如何探活、Phi 如何分级怀疑";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${done ? "var(--green-stroke)" : "var(--red-stroke)"}">${pct}% 已感染</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        done ? "ok" : "warn",
        "Gossip 收敛与 SWIM 判定",
        done ? "全覆盖" : "扩散中",
        [
          { label: "集群规模 N", val: String(this.N), cls: "blue" },
          { label: "扇出 fanout", val: String(this.fanout), cls: "amber" },
          { label: "已感染 / 轮次", val: `${this.infected.size}/${this.N} · r${this.round}`, cls: this.infected.size >= this.N ? "green" : "red" },
          { label: "SWIM 状态", val: this.swimDead < 0 ? "待机" : this.swimDetected ? `节点${this.swimDead} 已判定失败` : `探测节点${this.swimDead} 中`, cls: this.swimDetected ? "red" : "" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>Gossip 沙盘</span></div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>集群规模 N = <strong>${this.N}</strong></span></div>
          <input class="ctrl-slider" type="range" min="8" max="24" step="1" value="${this.N}" data-g="n" />
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>扇出 fanout = <strong>${this.fanout}</strong></span></div>
          <input class="ctrl-slider" type="range" min="1" max="4" step="1" value="${this.fanout}" data-g="f" />
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>手动推进</span></div>
          <div class="btn-row">
            <button class="action-btn" data-g-act="spread" type="button">扩散一轮</button>
            <button class="action-btn" data-g-act="restart" type="button">重启疫情</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>SWIM 故障检测演示</span></div>
          <div class="btn-row">
            <button class="action-btn danger" data-g-act="kill" type="button">击杀一个节点</button>
            <button class="action-btn" data-g-act="detect" type="button">触发判定</button>
          </div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "为什么 Gossip 是万级集群的花名册管理员？",
        `<p>中心化心跳在五千台机器上是 O(N²) 的带宽悬崖，单主 Raft 又扛不住几万节点。Gossip 换成「弱一致 + 流行病扩散」：每节点每轮只联系固定扇出的随机同伴，O(log N) 轮覆盖全网，单点没了、带宽摊平，还天然活过网络分区。</p>
         <ul>
           <li><strong>Push-Pull 推拉结合</strong>：前期靠 Push 指数爆发，后期靠 Pull 双指数扫尾，Karp/Shenker 证明 log₃N 轮高概率全覆盖。</li>
           <li><strong>SWIM 把探活和传谣言解耦</strong>：恒定 O(1) 探活负载，间接 ping-req 绕过不对称闪断，捎带免广播风暴。</li>
           <li><strong>Lifeguard / Phi</strong>：CPU/GC 卡顿不再误杀邻居；φ 怀疑度让「降权、暂停写、驱逐」分级响应。边界：Gossip 管不了强一致拓扑——现代系统是「3–5 节点共识管真相 + Gossip 管发现」的双层架构。</li>
         </ul>`,
        "../15-gossip-membership/",
        "DIST-15 Gossip、SWIM 与 Phi Accrual"
      );

      $("controls-panel").querySelectorAll("[data-g]").forEach((s) => {
        s.oninput = (e) => {
          const k = e.target.dataset.g;
          if (k === "n") this.N = Number(e.target.value);
          else this.fanout = Number(e.target.value);
          this.init();
          this.render();
        };
      });
      $("controls-panel").querySelectorAll("[data-g-act]").forEach((b) => {
        b.onclick = () => {
          const a = b.dataset.gAct;
          if (a === "spread") this.spreadRound();
          else if (a === "restart") this.init();
          else if (a === "kill") {
            const alive = [...Array(this.N).keys()].filter((i) => i !== this.swimDead);
            this.swimDead = alive[Math.floor(alive.length / 2)];
            this.swimDetected = false;
          } else if (a === "detect") {
            if (this.swimDead >= 0) this.swimDetected = true;
            if (this.swimDetected) awardBadge("swim_judge");
          }
          this.render();
        };
      });
    },
    next() { this.spreadRound(); this.render(); },
    prev() {},
    seek() {},
    reset() { stopPlayback(); this.swimDead = -1; this.init(); this.render(); },
  };

  /* ========================================================================
     TAB: CRDT 无冲突合并（DIST-11）——离线各自改，一合就收敛
     ======================================================================== */

  const tabCrdt = {
    kind: "gcounter", // "gcounter" | "orset"
    aOps: 3,
    bOps: 2,
    merged: false,

    aVal() { return this.kind === "gcounter" ? this.aOps : `+${this.aOps}果`; },
    bVal() { return this.kind === "gcounter" ? this.bOps : `+${this.bOps}蔬`; },

    render() {
      const W = 780, H = 430;
      const isG = this.kind === "gcounter";
      let svg = "";

      // Two replicas
      const mkReplica = (x, name, ops, tone) => {
        svg += sketchRect(x - 95, 60, 190, 150, { seed: `crdt-r-${name}`, fill: toneVar(tone, "fill"), stroke: toneVar(tone, "stroke"), width: 2.2, shadow: true });
        svg += svgText(x, 90, name, { size: 14, hand: true, weight: 700, fill: toneVar(tone, "text") });
        if (isG) {
          svg += svgText(x, 128, `计数 = ${ops}`, { size: 20, mono: true, weight: 800, fill: "var(--ink)" });
          svg += svgText(x, 152, `本地自增向量 [${name.endsWith("A") ? ops : 0}, ${name.endsWith("B") ? ops : 0}]`, { size: 9.5, mono: true, fill: "var(--ink-muted)" });
        } else {
          const items = name.endsWith("A") ? ["苹果", "香蕉", "牛奶"].slice(0, ops) : ["胡萝卜", "西兰花"].slice(0, ops);
          svg += svgText(x, 124, items.join(" · ") || "（空）", { size: 12, weight: 700, fill: "var(--ink)" });
          svg += svgText(x, 152, `各自带唯一 tag 的 add 集`, { size: 9.5, mono: true, fill: "var(--ink-muted)" });
        }
        svg += svgText(x, 186, "离线可写 · 无需协调", { size: 10.5, fill: "var(--ink-muted)" });
      };
      mkReplica(200, "副本 A", this.aOps, "blue");
      mkReplica(580, "副本 B", this.bOps, "green");

      // merge arrow + result
      const midY = 300;
      svg += sketchArrow(200, 210, 388, midY - 14, { seed: "crdt-ma", stroke: "var(--purple-stroke)", width: 2.4 });
      svg += sketchArrow(580, 210, 392, midY - 14, { seed: "crdt-mb", stroke: "var(--purple-stroke)", width: 2.4 });
      svg += svgText(390, midY - 40, this.merged ? "merge ✓" : "点「合并」", { size: 12, mono: true, weight: 700, fill: "var(--purple-stroke)" });

      const resX = 390, resY = midY + 6;
      svg += sketchRect(resX - 130, resY - 6, 260, 96, { seed: "crdt-res", fill: "var(--purple-fill)", stroke: "var(--purple-stroke)", width: 2.4, shadow: true });
      if (this.merged) {
        const res = isG ? this.aOps + this.bOps : "苹果·香蕉·牛奶·胡萝卜·西兰花";
        svg += svgText(resX, resY + 26, "合并结果", { size: 12, hand: true, weight: 700, fill: "var(--purple-text)" });
        svg += svgText(resX, resY + 56, isG ? `计数 = ${res}` : res, { size: 13.5, mono: true, weight: 800, fill: "var(--purple-text)" });
        svg += svgText(resX, resY + 78, "两边一致收敛 · 无冲突 · 无主", { size: 10, fill: "var(--ink-muted)" });
      } else {
        svg += svgText(resX, resY + 42, "尚未合并", { size: 13, mono: true, fill: "var(--ink-muted)" });
      }

      // verdict
      const vtone = this.merged ? "green" : "slate";
      const verdict = this.merged
        ? isG
          ? `✓ G-Counter：各分量取 max 再求和 ${this.aOps}+${this.bOps}=${this.aOps + this.bOps}，两副本收敛到同一值`
          : "✓ OR-Set：按唯一 tag 取并集，两边离线各自加的货都保留，收敛到同一购物清单"
        : "CRDT 的魔法：两边离线随便改，合并时按数学规则自动收敛，不需要主、不需要锁";
      svg += `<g><rect x="${W / 2 - 340}" y="${H - 40}" width="680" height="30" rx="8" fill="${toneVar(vtone, "fill")}" stroke="${toneVar(vtone, "stroke")}" stroke-width="2"/>`;
      svg += svgText(W / 2, H - 20, verdict, { size: 11, weight: 700, fill: toneVar(vtone, "text") });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(
        isG
          ? "G-Counter（只增计数器）：每个副本只涨自己的分量，合并时对各分量取 max 再求和——满足交换、结合、幂等，怎么合并都算得一样，天然无冲突。"
          : "OR-Set（观察移除集合）：每次 add 都带一个全局唯一 tag，合并取并集——A 加的水果和 B 加的蔬菜都保留；即便并发删除也只删它「看到过」的那份，不和别人的 add 打架。",
        false
      );
      setPlaybackUI(0, 0, false);
      $("stage-title").textContent = "CRDT：无冲突可复制数据类型 —— 离线改完一合就收敛";
      $("stage-subtitle").textContent = "调 A/B 两边的离线操作量，点「合并」看两个副本自动收敛到同一结果（无需主、无需锁）";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:var(--purple-stroke)">${isG ? "G-Counter" : "OR-Set"}</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        this.merged ? "ok" : "warn",
        "收敛性（Strong Eventual Consistency）",
        this.merged ? "已收敛" : "待合并",
        [
          { label: "CRDT 类型", val: isG ? "G-Counter（只增计数）" : "OR-Set（可增删集合）", cls: "blue" },
          { label: "副本 A 操作", val: String(this.aOps), cls: "blue" },
          { label: "副本 B 操作", val: String(this.bOps), cls: "green" },
          { label: "交换/结合/幂等", val: "满足 → 必收敛", cls: "purple" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>CRDT 沙盘</span></div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>数据结构类型</span></div>
          <div class="seg-control">
            <button class="seg-btn ${isG ? "active" : ""}" data-crdt-k="gcounter" type="button">G-Counter 计数</button>
            <button class="seg-btn ${!isG ? "active" : ""}" data-crdt-k="orset" type="button">OR-Set 购物车</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>副本 A 离线操作 = <strong>${this.aOps}</strong></span></div>
          <input class="ctrl-slider" type="range" min="0" max="5" step="1" value="${this.aOps}" data-crdt="a" />
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>副本 B 离线操作 = <strong>${this.bOps}</strong></span></div>
          <input class="ctrl-slider" type="range" min="0" max="5" step="1" value="${this.bOps}" data-crdt="b" />
        </div>
        <div class="ctrl-group">
          <div class="btn-row">
            <button class="action-btn" data-crdt-act="merge" type="button">${this.merged ? "重置" : "合并两个副本"}</button>
          </div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "CRDT 凭什么「怎么合并都不打架」？",
        `<p>强一致要主、要锁、要在线，换来的是分区下不可用。CRDT 走了另一条路：把数据结构设计成<strong>数学上的半格（semilattice）</strong>，合并操作天然满足交换律、结合律、幂等——无论按什么顺序、合并几次，最后都收敛到同一个确定结果。</p>
         <ul>
           <li><strong>G-Counter / PN-Counter</strong>：各副本只动自己的分量，取 max 求和。Redis 的计数、点赞数底层就这思想。</li>
           <li><strong>OR-Set / LWW-Register</strong>：靠唯一 tag 或时间戳定胜负，做购物车、协作文档。Riak、Redis CRDT、Figma 都在用。</li>
           <li><strong>边界</strong>：CRDT 只能表达「可交换合并」的语义，表达不了「账户余额绝不为负」这类需要全局约束的不变量——那仍要共识。</li>
         </ul>`,
        "../11-consistency-models-crdt/",
        "DIST-11 一致性谱系与 CRDT"
      );

      const rer = () => this.render();
      $("controls-panel").querySelectorAll("[data-crdt-k]").forEach((b) => {
        b.onclick = () => { this.kind = b.dataset.crdtK; this.merged = false; rer(); };
      });
      $("controls-panel").querySelectorAll("[data-crdt]").forEach((s) => {
        s.oninput = (e) => { this[e.target.dataset.crdt === "a" ? "aOps" : "bOps"] = Number(e.target.value); this.merged = false; rer(); };
      });
      $("controls-panel").querySelector("[data-crdt-act]").onclick = () => { this.merged = !this.merged; if (this.merged) awardBadge("crdt_converge"); rer(); };
    },
    next() { if (!this.merged) { this.merged = true; awardBadge("crdt_converge"); this.render(); } else stopPlayback(); },
    prev() {},
    seek() {},
    reset() { stopPlayback(); this.merged = false; this.render(); },
  };

  /* ========================================================================
     TAB: Chandy-Lamport 全局快照（DIST-16）——不停机切出一致切面
     ======================================================================== */

  const tabSnapshot = {
    step: 0,
    getFrames() {
      return [
        {
          tag: "① 三进程各自跑、消息在飞，要给全局拍张「不停机快照」",
          marker: false, seen: [false, false, false], inFlight: [["m", 0, 1]],
          caption: "P1/P2/P3 各自有本地状态，消息 m 正在 P1→P2 的路上。难点：你不能让全世界暂停，怎么切出一个「逻辑上同一时刻」的全局状态？",
          note: "naive 做法（同时喊停）会漏掉在途消息，或把『未来』的状态拍进去。",
        },
        {
          tag: "② 发起者 P1 记下自身状态，并向所有出边发 Marker（粉红线）",
          marker: true, seen: [true, false, false], inFlight: [["m", 0, 1]],
          caption: "P1 先记录自己的本地状态，再沿每条出边投出一个特殊消息 Marker（粉红波浪线）——Marker 本身不带数据，只是个「快照分界信号」。",
          note: "FIFO 通道是关键：Marker 保证「在 Marker 之前发出的普通消息」一定先于 Marker 到达。",
        },
        {
          tag: "③ P2 首次收到 Marker：记自己状态，并把『在途 m』补记进通道",
          marker: true, seen: [true, true, false], inFlight: [["m", 0, 1, true]],
          caption: "P2 第一次见 Marker：先记录自己此刻状态，然后对 P1→P2 这条入边开始「监听」，把 Marker 之前到达的 m 记入该通道状态。这样快照既不漏 m 也不重复。",
          note: "规则：首次收 Marker 的进程，立刻记录自身状态并把 Marker 转发到所有出边；在 Marker 之前到达的旧消息入『通道状态』。",
        },
        {
          tag: "④ 所有进程记完、所有通道清空 → 得到一个因果一致的全局切面",
          marker: true, seen: [true, true, true], inFlight: [],
          caption: "P3 也记录完毕。现在：每个进程有一段本地状态，每条通道有一段「在 Marker 前到达」的消息序列——拼起来就是一个因果一致的全局快照，可用于死锁检测、断点恢复、Exactly-Once 对齐。",
          note: "Flink 的 Checkpoint Barrier、Kafka Streams 的可恢复状态，本质都是 Chandy-Lamport 这套 Marker 切割的工程化。",
        },
      ];
    },

    render() {
      const frames = this.getFrames();
      this.step = Math.max(0, Math.min(this.step, frames.length - 1));
      const f = frames[this.step];
      const W = 780, H = 430;
      const rowY = [96, 216, 336];
      let svg = "";

      // process lanes
      ["P1", "P2", "P3"].forEach((nm, r) => {
        const seen = f.seen[r];
        svg += sketchRect(30, rowY[r] - 32, 88, 58, { seed: `snap-l-${r}`, fill: seen ? "var(--pink-fill, var(--amber-fill))" : "var(--paper-card)", stroke: seen ? "var(--amber-stroke)" : "var(--ink)", width: 2, shadow: true });
        svg += svgText(74, rowY[r] - 4, nm, { size: 15, hand: true, weight: 700 });
        svg += svgText(74, rowY[r] + 15, seen ? "已记录 ✓" : "运行中", { size: 10, mono: true, fill: seen ? "var(--amber-stroke)" : "var(--ink-muted)" });
        svg += sketchLine(126, rowY[r], W - 30, rowY[r], { seed: `snap-line-${r}`, stroke: seen ? "var(--amber-stroke)" : "var(--paper-border)", width: 1.6, dashed: !seen });
      });

      // normal message + marker flow
      const mx = 300;
      if (f.inFlight.length && f.inFlight[0][0] === "m") {
        const saved = f.inFlight[0][3];
        svg += sketchArrow(150 + 60, rowY[0], 430 + 60, rowY[1], { seed: "snap-m", stroke: saved ? "var(--green-stroke)" : "var(--blue-stroke)", width: 2.2, head: 10 });
        svg += svgText(392, (rowY[0] + rowY[1]) / 2 - 8, saved ? "m（已计入快照）" : "m（在途）", { size: 11, mono: true, weight: 700, fill: saved ? "var(--green-stroke)" : "var(--blue-stroke)" });
      }
      if (f.marker) {
        // marker waves from P1 to P2 and P3
        svg += sketchZigzag(150, rowY[0] + 4, 470, rowY[1] - 8, { stroke: "var(--purple-stroke)", width: 2 });
        svg += sketchZigzag(150, rowY[0] + 10, 470, rowY[2] - 8, { stroke: "var(--purple-stroke)", width: 2 });
        svg += svgText(560, rowY[1] - 30, "Marker", { size: 11, mono: true, weight: 700, fill: "var(--purple-stroke)" });
      }

      // snapshot cut line
      if (this.step >= 3) {
        svg += sketchLine(140, 40, 610, 380, { seed: "snap-cut", stroke: "var(--green-stroke)", width: 2.2, dashed: "8 5" });
        svg += svgText(632, 210, "一致切面 ✂", { size: 12, weight: 700, fill: "var(--green-stroke)" });
      }

      const done = this.step === frames.length - 1;
      if (done) awardBadge("snap_cut");
      const vtone = done ? "green" : "slate";
      const verdict = done ? "✓ 进程状态 + 通道消息拼成因果一致全局快照" : "按播放键看 Marker 如何「染色」全图";
      svg += `<g><rect x="${W / 2 - 300}" y="${H - 40}" width="600" height="30" rx="8" fill="${toneVar(vtone, "fill")}" stroke="${toneVar(vtone, "stroke")}" stroke-width="2"/>`;
      svg += svgText(W / 2, H - 20, verdict, { size: 11.5, weight: 700, fill: toneVar(vtone, "text") });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(f.caption, false);
      setPlaybackUI(this.step, frames.length, true);
      $("stage-title").textContent = "Chandy-Lamport 全局快照：不停机切出一致切面";
      $("stage-subtitle").textContent = "看一支「Marker」如何顺着 FIFO 通道给全图染色，切出既不漏也不重的一致状态";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:var(--purple-stroke)">${esc(f.tag.split("：")[0])}</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        done ? "ok" : "warn",
        "全局一致性（Consistent Cut）",
        done ? "已达成" : "进行中",
        [
          { label: "已记录进程", val: `${f.seen.filter(Boolean).length}/3`, cls: "blue" },
          { label: "在途消息 m", val: f.inFlight.length ? (f.inFlight[0][3] ? "已计入" : "待补记") : "已清空", cls: f.inFlight.length && !f.inFlight[0][3] ? "amber" : "green" },
          { label: "是否需要停机", val: "否（Marker 顺流切割）", cls: "green" },
          { label: "工业映射", val: "Flink Barrier / 断点恢复", cls: "" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>快照推进</span></div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>关键帧</span></div>
          <div class="btn-row">
            <button class="action-btn" data-snap-jump="1" type="button">投放 Marker</button>
            <button class="action-btn" data-snap-jump="2" type="button">补记在途消息</button>
            <button class="action-btn" data-snap-jump="3" type="button">得到一致切面</button>
          </div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "Chandy-Lamport 为什么能「不停机拍全局照」？",
        `<p>${esc(f.note)}</p>
         <ul>
           <li><strong>核心 trick</strong>：利用 FIFO 通道，让 Marker 充当「时间分界」。进程首次见 Marker 就记录自身状态，并把之后到 Marker 为止的旧消息计入「通道状态」——既不丢在途消息，也不把未来混进来。</li>
           <li><strong>正确性</strong>：拼出的切面满足因果一致性——快照里若包含「收 m」的状态，就必然包含「发 m」对应的状态，不会出现「收到了却没发」的鬼影。</li>
           <li><strong>工程化</strong>：Flink 的 Checkpoint Barrier、分布式死锁检测、「恰好一次」语义的对齐点，都是这套 1985 年算法的直系后代。</li>
         </ul>`,
        "../16-snapshots-streaming/",
        "DIST-16 全局快照与流式容错"
      );

      $("controls-panel").querySelectorAll("[data-snap-jump]").forEach((b) => {
        b.onclick = () => { stopPlayback(); this.step = Number(b.dataset.snapJump); this.render(); };
      });
    },
    next() { const len = this.getFrames().length; if (this.step < len - 1) this.step++; else stopPlayback(); this.render(); },
    prev() { if (this.step > 0) this.step--; this.render(); },
    seek(i) { this.step = i; this.render(); },
    reset() { stopPlayback(); this.step = 0; this.render(); },
  };

  /* ========================================================================
     TAB 6: S3 原生 CAS 无盘共识 vs Multi-Raft 账本实验室 (DIST-20)
     ======================================================================== */

  const tab5 = {
    ingestMb: 100,
    retainDays: 7,
    crossAzPrice: 0.02,
    flushMs: 250,
    writers: 1,
    compute() {
      const secMo = 30 * 86400;
      const monthlyGb = (this.ingestMb * secMo) / 1024;
      const crossAzMult = 2 / 3 + 2 + 2 / 3; // 3.333x
      const classicCrossAz = monthlyGb * crossAzMult * this.crossAzPrice;
      const classicEbs = (monthlyGb * 3 * 0.08 * this.retainDays) / 30;
      const classicTotal = classicCrossAz + classicEbs;

      const s3Storage = (monthlyGb * 0.023 * this.retainDays) / 30;
      const putsPerSec = 1000 / this.flushMs;
      const s3Put = ((putsPerSec * secMo) / 1000) * 0.005;
      const s3Total = s3Storage + s3Put;
      const batchMb = (this.ingestMb * this.flushMs) / 1000;
      const p99Ms = this.flushMs + 35 + batchMb * 1.4;
      const ratio = classicTotal / Math.max(1, s3Total);
      // Match sim_zero_disk contention curve (active prob 0.85)
      const contentionMap = { 1: 0.0, 2: 43.3, 4: 71.1, 8: 85.4 };
      return {
        monthlyTb: monthlyGb / 1024,
        classicCrossAz,
        classicEbs,
        classicTotal,
        s3Storage,
        s3Put,
        s3Total,
        batchMb,
        p99Ms,
        ratio,
        wasted412: contentionMap[this.writers] || 0,
      };
    },
    render() {
      const m = this.compute();
      $("stage-title").textContent = "S3 原生 CAS 无盘共识 vs Multi-Raft 成本与延迟实验室";
      $("stage-subtitle").textContent = "实时调节写入带宽、跨 AZ 单价与攒包窗口，重现 DIST-20 跨 AZ 账单 22 倍落差与 412 冲突放大";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:var(--green-stroke)">节省 ${m.ratio.toFixed(1)}× 成本</span>`;

      const W = 760;
      const H = 415;
      let svg = "";

      // Left Panel: Monthly Cost Stacked Bar Chart
      const lx = 22;
      const ly = 24;
      const lw = 345;
      const lh = 368;
      svg += sketchRect(lx, ly, lw, lh, { seed: "zd-left", fill: "var(--paper-bg)", stroke: "var(--ink)", shadow: true });
      svg += svgText(lx + lw / 2, ly + 26, "月度账单对比（USD / 月）", { size: 14.5, hand: true });

      const baseY = ly + lh - 56;
      const maxH = 230;
      const maxUsd = Math.max(m.classicTotal, m.s3Total, 500) * 1.12;
      const scale = (usd) => (usd / maxUsd) * maxH;

      // Classic bar (Cross-AZ + EBS)
      const cX = lx + 62;
      const bW = 86;
      const hEbs = scale(m.classicEbs);
      const hAz = scale(m.classicCrossAz);
      svg += sketchRect(cX, baseY - hEbs, bW, Math.max(3, hEbs), { seed: "zd-ebs", fill: "var(--amber-fill)", stroke: "var(--amber-stroke)", rx: 4 });
      svg += sketchRect(cX, baseY - hEbs - hAz, bW, Math.max(3, hAz), { seed: "zd-az", fill: "var(--red-fill)", stroke: "var(--red-stroke)", rx: 4 });
      svg += svgText(cX + bW / 2, baseY - hEbs - hAz - 10, `$${Math.round(m.classicTotal).toLocaleString()}`, { size: 13.5, mono: true, weight: 700, fill: "var(--red-stroke)" });
      svg += svgText(cX + bW / 2, baseY + 20, "3-AZ Multi-Raft", { size: 12, weight: 700 });
      svg += svgText(cX + bW / 2, baseY + 36, `跨AZ $${Math.round(m.classicCrossAz).toLocaleString()}`, { size: 10.5, mono: true, fill: "var(--red-stroke)" });

      // Zero-Disk S3 bar (S3 storage + S3 PUT)
      const sX = lx + 198;
      const hS3s = scale(m.s3Storage);
      const hS3p = scale(m.s3Put);
      svg += sketchRect(sX, baseY - hS3s, bW, Math.max(3, hS3s), { seed: "zd-s3s", fill: "var(--green-fill)", stroke: "var(--green-stroke)", rx: 4 });
      svg += sketchRect(sX, baseY - hS3s - hS3p, bW, Math.max(3, hS3p), { seed: "zd-s3p", fill: "var(--blue-fill)", stroke: "var(--blue-stroke)", rx: 4 });
      svg += svgText(sX + bW / 2, baseY - hS3s - hS3p - 10, `$${m.s3Total.toFixed(0)}`, { size: 13.5, mono: true, weight: 700, fill: "var(--green-stroke)" });
      svg += svgText(sX + bW / 2, baseY + 20, "Zero-Disk S3", { size: 12, weight: 700 });
      svg += svgText(sX + bW / 2, baseY + 36, `PUT $${m.s3Put.toFixed(0)} · 0跨AZ`, { size: 10.5, mono: true, fill: "var(--green-stroke)" });

      svg += sketchLine(lx + 32, baseY, lx + lw - 24, baseY, { stroke: "var(--ink)", width: 1.6, single: true });

      // Right Top: Flush Interval Knee Curve (Cost vs P99 Latency)
      const rx = 385;
      const ry = 24;
      const rw = 353;
      const rh = 220;
      svg += sketchRect(rx, ry, rw, rh, { seed: "zd-knee", fill: "var(--paper-bg)", stroke: "var(--ink)", shadow: true });
      svg += svgText(rx + rw / 2, ry + 24, "攒包窗口拐点：PUT 费（蓝）vs P99 延迟（紫）", { size: 13, hand: true });

      const fPts = [10, 50, 100, 250, 500];
      const gx = rx + 42;
      const gy = ry + 42;
      const gw = rw - 66;
      const gh = 136;
      svg += sketchLine(gx, gy + gh, gx + gw, gy + gh, { stroke: "var(--ink)", width: 1.4, single: true });
      svg += sketchLine(gx, gy, gx, gy + gh, { stroke: "var(--ink)", width: 1.4, single: true });

      const putCurve = [];
      const latCurve = [];
      const maxPut = (((1000 / 10) * 30 * 86400) / 1000) * 0.005;
      const maxLat = 500 + 35 + ((this.ingestMb * 500) / 1000) * 1.4;
      fPts.forEach((fm, idx) => {
        const px = gx + (idx / (fPts.length - 1)) * gw;
        const pUsd = (((1000 / fm) * 30 * 86400) / 1000) * 0.005;
        const lat = fm + 35 + ((this.ingestMb * fm) / 1000) * 1.4;
        putCurve.push(`${f1(px)},${f1(gy + gh - (pUsd / maxPut) * gh)}`);
        latCurve.push(`${f1(px)},${f1(gy + gh - (lat / maxLat) * gh)}`);
        svg += svgText(px, gy + gh + 16, `${fm}ms`, { size: 10, mono: true, fill: fm === this.flushMs ? "var(--amber-stroke)" : "var(--ink-muted)" });
      });
      svg += `<polyline points="${putCurve.join(" ")}" fill="none" stroke="var(--blue-stroke)" stroke-width="2.5"/>`;
      svg += `<polyline points="${latCurve.join(" ")}" fill="none" stroke="var(--purple-stroke)" stroke-width="2.5" stroke-dasharray="6 3"/>`;

      // Highlight current flush_ms dot
      const curIdx = fPts.reduce((best, val, idx) => (Math.abs(val - this.flushMs) < Math.abs(fPts[best] - this.flushMs) ? idx : best), 0);
      const dotX = gx + (curIdx / (fPts.length - 1)) * gw;
      svg += sketchLine(dotX, gy, dotX, gy + gh, { stroke: "var(--amber-stroke)", width: 1.8, dashed: "4 3", single: true });

      // Right Bottom: If-None-Match 412 Contention Meter
      const cy2 = 260;
      const ch2 = 132;
      svg += sketchRect(rx, cy2, rw, ch2, { seed: "zd-412", fill: "var(--paper-bg)", stroke: "var(--ink)", shadow: true });
      svg += svgText(rx + rw / 2, cy2 + 24, `If-None-Match CAS 争抢放大（${this.writers} 个并发写者）`, { size: 13, hand: true });
      const barX = rx + 26;
      const barY = cy2 + 46;
      const barFullW = rw - 52;
      svg += sketchRect(barX, barY, barFullW, 28, { seed: "zd-meter-bg", fill: "var(--paper-panel)", stroke: "var(--ink)", rx: 6 });
      const fillW = Math.max(4, (m.wasted412 / 100) * barFullW);
      const mTone = m.wasted412 > 50 ? "red" : m.wasted412 > 0 ? "amber" : "green";
      if (m.wasted412 > 0) {
        svg += sketchRect(barX, barY, fillW, 28, { seed: "zd-meter-fg", fill: toneVar(mTone, "fill"), stroke: toneVar(mTone, "stroke"), rx: 6 });
      }
      svg += svgText(rx + rw / 2, barY + 19, `412 Precondition Failed 浪费率：${m.wasted412.toFixed(1)}%`, {
        size: 12,
        mono: true,
        weight: 700,
        fill: toneVar(mTone, "text"),
      });
      svg += svgText(
        rx + rw / 2,
        cy2 + 106,
        this.writers === 1 ? "单写者 + Epoch Fencing：零 412 冲突，最佳工程形态" : "多写者裸抢同一 Manifest Key：带宽与延迟急剧退化",
        { size: 11.5, fill: this.writers === 1 ? "var(--green-stroke)" : "var(--red-stroke)" }
      );

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(
        `月写入 ${m.monthlyTb.toFixed(1)} TB：经典 3-AZ 总账单 $${m.classicTotal.toFixed(0)} vs S3 无盘 $${m.s3Total.toFixed(2)}（省 ${(100 - (100 * m.s3Total) / m.classicTotal).toFixed(1)}%），P99 写提交约 ${m.p99Ms.toFixed(1)} ms。`,
        m.wasted412 > 50
      );
      setPlaybackUI(0, 1, false);

      $("invariant-panel").innerHTML = renderStatusCard(
        m.wasted412 > 50 ? "violated" : m.p99Ms > 400 ? "warn" : "ok",
        m.wasted412 > 50 ? "CAS 争抢失控 (412 风暴)" : `成本降至 1 / ${m.ratio.toFixed(1)}`,
        m.wasted412 > 50 ? "412 STORM" : `${m.ratio.toFixed(1)}× CHEAPER`,
        [
          { label: "3-AZ 经典月账单", val: `$${Math.round(m.classicTotal).toLocaleString()}`, cls: "red" },
          { label: "S3 无盘月账单", val: `$${m.s3Total.toFixed(2)}`, cls: "green" },
          { label: "估算 P99 提交", val: `${m.p99Ms.toFixed(1)} ms`, cls: "blue" },
          { label: "单批次对象大小", val: `${m.batchMb.toFixed(1)} MB`, cls: "" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>账本参数调节器</span></div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>写入吞吐</span><span class="val-pill">${this.ingestMb} MB/s</span></div>
          <input id="zd-mb" class="range-input" type="range" min="10" max="500" step="10" value="${this.ingestMb}"/>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>跨 AZ 流量双边单价</span><span class="val-pill">$${this.crossAzPrice.toFixed(3)}/GB</span></div>
          <input id="zd-az" class="range-input" type="range" min="0.01" max="0.04" step="0.005" value="${this.crossAzPrice}"/>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>S3 攒包刷盘窗口</span><span class="val-pill">${this.flushMs} ms</span></div>
          <input id="zd-flush" class="range-input" type="range" min="10" max="500" step="10" value="${this.flushMs}"/>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>数据留存天数</span><span class="val-pill">${this.retainDays} 天</span></div>
          <input id="zd-ret" class="range-input" type="range" min="1" max="30" step="1" value="${this.retainDays}"/>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>并发争抢 Manifest 写者数 K</span></div>
          <div class="seg-control">
            ${[1, 2, 4, 8].map((k) => `<button class="seg-btn ${this.writers === k ? (k > 2 ? "active danger-active" : "active green-active") : ""}" data-zd-k="${k}" type="button">K=${k}</button>`).join("")}
          </div>
        </div>
      `;

      $("zd-mb").oninput = (e) => { this.ingestMb = Number(e.target.value); this.render(); };
      $("zd-az").oninput = (e) => { this.crossAzPrice = Number(e.target.value); this.render(); };
      $("zd-flush").oninput = (e) => { this.flushMs = Number(e.target.value); this.render(); };
      $("zd-ret").oninput = (e) => { this.retainDays = Number(e.target.value); this.render(); };
      $("controls-panel").querySelectorAll("[data-zd-k]").forEach((b) => {
        b.onclick = () => { this.writers = Number(b.dataset.zdK); this.render(); };
      });

      $("explainer-panel").innerHTML = renderExplainer(
        "跨 AZ 流量税为何催生了无盘对象存储共识？",
        `<p>在 3-AZ 传统 Kafka / Multi-Raft 架构里，每写 1 GB 业务数据，生产者跨区路由、主从 2 份跨区同步加消费者跨区拉取合计放大 <code>3.33×</code>。默认参数精确对齐 <code>sim.py zero_disk</code>：经典月账单 <strong>$31,050</strong> vs S3 无盘 <strong>$1,410.28</strong>。</p>
         <p>代价也很诚实：用 <code>100–350 ms</code> 攒包延迟换掉 95% 账单；且 S3 <code>If-None-Match</code> 只适合单写者 Epoch Fencing，多写者裸抢会把 412 浪费率推爆至 85.4%。</p>`,
        "../20-zero-disk-object-store-consensus/",
        "DIST-20 对象存储原生共识"
      );
    },
    next() {},
    prev() {},
    seek() {},
    reset() {
      this.ingestMb = 100;
      this.retainDays = 7;
      this.crossAzPrice = 0.02;
      this.flushMs = 250;
      this.writers = 1;
      this.render();
    },
  };

  /* ========================================================================
     TAB 7: Mini-DST 浏览器混沌猎雷台 + Python 实测轨迹回放 (DIST-06/07/18)
     ======================================================================== */

  const tab6 = {
    sourceKind: "python", // "python" | "browser"
    userRanBrowser: false,
    pyKey: "stale-matched-idx",
    bug: "stale-matched-idx",
    seed: 56,
    dropRate: 0.06,
    partitionProb: 1.0,
    trace: null,
    step: 0,
    hunting: false,
    huntStatus: "",
    huntCls: "",
    loadPythonPreset(key) {
      stopPlayback();
      this.sourceKind = "python";
      this.pyKey = key;
      if (appState.traces && appState.traces.mini_dst && appState.traces.mini_dst[key]) {
        this.trace = appState.traces.mini_dst[key];
        this.bug = this.trace.bug;
        this.seed = this.trace.seed;
        this.step = this.trace.violated ? Math.max(0, this.trace.steps.length - 1) : 0;
        this.huntStatus = `已载入 Python 端 mini_dst.py 实测轨迹 (${key}, seed=${this.seed}, 共 ${this.trace.steps.length} 帧)`;
        this.huntCls = this.trace.violated ? "hit" : "clean";
      } else {
        // Fallback: run browser engine immediately so page is always interactive even on file://
        this.runBrowserOnce();
      }
      this.render();
    },
    runBrowserOnce(isUserAction) {
      stopPlayback();
      if (!window.MiniDSTEngine) return;
      if (isUserAction) this.userRanBrowser = true;
      this.sourceKind = "browser";
      const res = window.MiniDSTEngine.runSimulation({
        seed: this.seed,
        ticks: 2500,
        bug: this.bug,
        dropRate: this.dropRate,
        partitionProb: this.partitionProb,
        recordTrace: true,
      });
      this.trace = res;
      this.step = res.violated ? Math.max(0, res.steps.length - 1) : 0;
      this.huntStatus = res.violated
        ? `浏览器现跑命中！seed=${this.seed} 在 tick=${res.violation_detail?.tick || res.ticks} 触发 ${res.violation_type}`
        : `浏览器现跑完毕：seed=${this.seed}，0 Safety 违例，提交 ${res.stats.committed_count} 条日志`;
      this.huntCls = res.violated ? "hit" : "clean";
      this.render();
    },
    startBrowserHunt() {
      if (this.hunting || !window.MiniDSTEngine) return;
      stopPlayback();
      this.hunting = true;
      this.sourceKind = "browser";
      const maxSeeds = 150;
      let curSeed = 0;
      this.huntStatus = `正在浏览器扫描 Seed 0..${maxSeeds - 1}（bug=${this.bug}）...`;
      this.huntCls = "";
      this.render();

      const scanBatch = () => {
        if (!this.hunting) return;
        const batchEnd = Math.min(curSeed + 6, maxSeeds);
        for (let s = curSeed; s < batchEnd; s++) {
          const r = window.MiniDSTEngine.runSimulation({
            seed: s,
            ticks: 2500,
            bug: this.bug,
            dropRate: this.dropRate,
            partitionProb: this.partitionProb,
            recordTrace: false,
          });
          if (r.violated) {
            const full = window.MiniDSTEngine.runSimulation({
              seed: s,
              ticks: 2500,
              bug: this.bug,
              dropRate: this.dropRate,
              partitionProb: this.partitionProb,
              recordTrace: true,
            });
            this.hunting = false;
            this.seed = s;
            this.trace = full;
            this.step = Math.max(0, full.steps.length - 1);
            this.huntStatus = `🎯 猎雷命中！扫描 ${s + 1} 颗种子在 seed=${s} (tick=${full.violation_detail?.tick}) 抓出 ${full.violation_type}！`;
            this.huntCls = "hit";
            this.render();
            return;
          }
        }
        curSeed = batchEnd;
        const progEl = $("dst-hunt-box");
        if (progEl) {
          progEl.textContent = `正在浏览器扫描 Seed ${curSeed}/${maxSeeds}（bug=${this.bug}）...`;
        }
        if (curSeed < maxSeeds) {
          setTimeout(scanBatch, 10);
        } else {
          this.hunting = false;
          this.huntStatus = `扫完 ${maxSeeds} 颗种子（bug=${this.bug}）：0 次 Safety 违例！`;
          this.huntCls = "clean";
          this.render();
        }
      };
      setTimeout(scanBatch, 15);
    },
    render() {
      if (!this.trace) {
        if (appState.traces && appState.traces.mini_dst && appState.traces.mini_dst[this.pyKey]) {
          this.trace = appState.traces.mini_dst[this.pyKey];
          this.step = this.trace.violated ? Math.max(0, this.trace.steps.length - 1) : 0;
        } else if (window.MiniDSTEngine) {
          this.runBrowserOnce();
          return;
        }
      }
      const tr = this.trace;
      const steps = tr ? tr.steps || [] : [];
      this.step = Math.max(0, Math.min(this.step, Math.max(0, steps.length - 1)));
      const st = steps[this.step];

      $("stage-title").textContent = "Mini-DST 确定性混沌猎雷台（5 节点 Raft）";
      $("stage-subtitle").textContent =
        this.sourceKind === "python"
          ? `当前轨迹来源：Python 端 labs/mini-dst/mini_dst.py 实测导出 · bug=${tr?.bug} · seed=${tr?.seed}`
          : `当前轨迹来源：浏览器内纯 JS 同构引擎实时仿真 · bug=${tr?.bug} · seed=${tr?.seed}`;
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${tr?.violated ? "var(--red-stroke)" : "var(--green-stroke)"}">${tr?.violated ? `BUG: ${tr.violation_type}` : "0 VIOLATIONS"}</span>`;

      const W = 760;
      const H = 455;
      let svg = "";

      if (st) {
        const names = ["S0", "S1", "S2", "S3", "S4"];
        // Top half: 5-node topology + partition fences + recent messages
        const cx = 190;
        const cy = 112;
        const R = 78;
        const pos = {};
        names.forEach((n, i) => {
          const a = -Math.PI / 2 + (i * 2 * Math.PI) / 5;
          pos[n] = { x: cx + R * Math.cos(a), y: cy + R * Math.sin(a) };
        });

        // Map node -> partition group id
        const partOf = {};
        (st.partition || [names]).forEach((grp, gi) => {
          grp.forEach((n) => { partOf[n] = gi; });
        });
        const isPartitioned = (st.partition || []).length > 1;

        // Edges
        for (let i = 0; i < 5; i++) {
          for (let j = i + 1; j < 5; j++) {
            const a = names[i];
            const b = names[j];
            const split = partOf[a] !== partOf[b];
            svg += sketchLine(pos[a].x, pos[a].y, pos[b].x, pos[b].y, {
              seed: `dst-e-${a}-${b}`,
              stroke: split ? "var(--red-stroke)" : "var(--paper-border)",
              width: split ? 1.1 : 1.3,
              dashed: split ? "4 5" : false,
              single: true,
            });
          }
        }

        // Recent messages (up to last 6)
        (st.recent_messages || []).slice(-6).forEach((msg, mi) => {
          const p1 = pos[msg.src];
          const p2 = pos[msg.dst];
          if (!p1 || !p2) return;
          const dx = p2.x - p1.x;
          const dy = p2.y - p1.y;
          const d = Math.hypot(dx, dy) || 1;
          const color = msg.dropped ? "var(--red-stroke)" : msg.kind.includes("Vote") ? "var(--purple-stroke)" : "var(--blue-stroke)";
          svg += sketchArrow(
            p1.x + (dx / d) * 25,
            p1.y + (dy / d) * 25,
            p2.x - (dx / d) * 27,
            p2.y - (dy / d) * 27,
            { seed: `dst-m-${this.step}-${mi}`, stroke: color, width: 1.7, dashed: msg.dropped ? "4 4" : false, head: 7 }
          );
        });

        // Nodes
        names.forEach((n) => {
          const p = pos[n];
          const nd = st.nodes[n] || {};
          const dead = !nd.alive;
          const tone = dead ? "slate" : nd.role === "leader" ? "amber" : nd.role === "candidate" ? "purple" : "blue";
          svg += sketchCircle(p.x, p.y, 23, {
            seed: `dst-n-${n}`,
            fill: toneVar(tone, "fill"),
            stroke: toneVar(tone, "stroke"),
            dashed: dead,
            shadow: !dead,
          });
          svg += svgText(p.x, p.y - 1, n, { size: 12.5, weight: 700, fill: dead ? "var(--ink-muted)" : toneVar(tone, "text") });
          svg += svgText(p.x, p.y + 13, `T${nd.term || 0}`, { size: 10.5, mono: true, fill: dead ? "var(--ink-muted)" : toneVar(tone, "text") });
          if (dead) {
            svg += sketchLine(p.x - 13, p.y - 13, p.x + 13, p.y + 13, { stroke: "var(--red-stroke)", width: 2.2, single: true });
            svg += sketchLine(p.x + 13, p.y - 13, p.x - 13, p.y + 13, { stroke: "var(--red-stroke)", width: 2.2, single: true });
          }
        });

        // Top-right: Partition & Event Summary Card
        svg += sketchRect(380, 20, 358, 178, { seed: "dst-meta", fill: "var(--paper-bg)", stroke: "var(--ink)", shadow: true });
        svg += svgText(396, 44, `虚拟时钟 Tick #${st.tick}`, { anchor: "start", size: 14.5, mono: true, weight: 700, fill: "var(--blue-stroke)" });
        svg += svgText(396, 68, `网络拓扑：${(st.partition || [names]).map((g) => "[" + g.join(",") + "]").join("  |  ")}`, {
          anchor: "start",
          size: 11.5,
          mono: true,
          fill: isPartitioned ? "var(--red-stroke)" : "var(--green-stroke)",
        });
        svg += svgText(396, 92, "近期网络报文（蓝=Append · 紫=Vote · 红虚=丢包）：", { anchor: "start", size: 11, fill: "var(--ink-muted)" });
        (st.recent_messages || []).slice(-4).forEach((m, mi) => {
          const line = `t=${m.tick} ${m.src}→${m.dst} ${m.kind.replace("AppendEntries", "AE")} T${m.term}${m.dropped ? " [DROP]" : ""}`;
          svg += svgText(396, 112 + mi * 19, line, { anchor: "start", size: 11, mono: true, fill: m.dropped ? "var(--red-stroke)" : "var(--ink)" });
        });

        // Bottom half: 5-node Log Tails (last 5 slots per node)
        svg += sketchLine(20, 212, W - 20, 212, { stroke: "var(--paper-border)", width: 1.5, dashed: true });
        svg += svgText(28, 232, "五节点日志尾部快照（高亮红框 = 被覆写的已提交冲突槽位）", { anchor: "start", size: 13, hand: true });

        const conflictIdx = tr.violated && tr.violation_detail ? tr.violation_detail.conflict_index : -1;
        const isLastViolated = tr.violated && this.step === steps.length - 1;

        names.forEach((n, rIdx) => {
          const y = 246 + rIdx * 40;
          const nd = st.nodes[n] || {};
          const roleTag = !nd.alive ? "DEAD" : nd.role === "leader" ? "LDR" : nd.role === "candidate" ? "CND" : "FLW";
          svg += svgText(28, y + 22, `${n} ${roleTag} c=${nd.commit_index || 0}`, {
            anchor: "start",
            size: 11.5,
            mono: true,
            weight: 700,
            fill: !nd.alive ? "var(--ink-muted)" : nd.role === "leader" ? "var(--amber-stroke)" : "var(--ink)",
          });
          const tail = nd.log_tail || [];
          tail.slice(-5).forEach((e, ci) => {
            const sx = 158 + ci * 116;
            const isConf = isLastViolated && e.idx === conflictIdx;
            const isCom = e.idx <= (nd.commit_index || 0);
            const tone = isConf ? "red" : isCom ? "green" : "blue";
            svg += sketchRect(sx, y + 3, 108, 30, {
              seed: `dst-lt-${n}-${e.idx}-${e.term}`,
              fill: toneVar(tone, "fill"),
              stroke: toneVar(tone, "stroke"),
              width: isConf ? 2.6 : 1.5,
              rx: 5,
            });
            svg += svgText(sx + 54, y + 16, `#${e.idx} T${e.term}`, { size: 10.5, mono: true, weight: 700, fill: toneVar(tone, "text") });
            svg += svgText(sx + 54, y + 28, e.cmd, { size: 9.8, mono: true, fill: toneVar(tone, "text") });
          });
          if (!tail.length) {
            svg += svgText(166, y + 22, "(日志为空)", { anchor: "start", size: 11, mono: true, fill: "var(--ink-muted)" });
          }
        });
      }

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      const isVioStep = !!(tr && tr.violated && this.step === steps.length - 1);
      setCaption(st ? `[Tick ${st.tick}] ${st.event}` : "点击右侧加载实测反例或启动浏览器猎雷", isVioStep);
      setPlaybackUI(this.step, Math.max(1, steps.length), steps.length > 0);

      const vd = tr?.violation_detail;
      $("invariant-panel").innerHTML = renderStatusCard(
        isVioStep ? "violated" : tr?.violated ? "warn" : "ok",
        isVioStep ? `${tr.violation_type} 违例触发` : tr?.violated ? "本轨迹含 Safety 违例（未到终帧）" : "Election & SM Safety 全绿",
        isVioStep ? "VIOLATED" : tr?.violated ? "HUNTED" : "OK",
        [
          { label: "Seed / Bug", val: `#${tr?.seed ?? "-"} · ${tr?.bug ?? "-"}`, cls: tr?.violated ? "red" : "green" },
          { label: "已提交 / 丢包", val: `${tr?.stats?.committed_count ?? 0} / ${tr?.stats?.messages_dropped ?? 0}`, cls: "blue" },
          { label: "最高 Term / 分区", val: `T${tr?.stats?.max_term ?? 0} / ${tr?.stats?.partitions ?? 0}次`, cls: "" },
          { label: "冲突日志槽", val: vd?.conflict_index ? `#${vd.conflict_index} @ t=${vd.tick}` : "无", cls: vd?.conflict_index ? "red" : "green" },
        ]
      );
      if (tr?.violated) awardBadge("tlc_slayer");

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>1. 载入 Python 实测轨迹</span></div>
        <div class="ctrl-group">
          <div class="btn-row">
            <button class="action-btn danger" data-dst-py="no-current-term-commit" type="button">Fig.8 漏洞 (seed=4)</button>
            <button class="action-btn danger" data-dst-py="stale-matched-idx" type="button">ClickHouse #134150 (seed=56)</button>
            <button class="action-btn green" data-dst-py="healthy-reference" type="button">健康基线 (seed=4)</button>
          </div>
        </div>
        <div class="panel-heading" style="margin-top:12px"><span>2. 浏览器实时混沌猎雷</span></div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>缺陷注入模式</span></div>
          <select id="dst-bug-sel" class="select-input">
            <option value="none" ${this.bug === "none" ? "selected" : ""}>none（全护栏健康 Raft）</option>
            <option value="no-current-term-commit" ${this.bug === "no-current-term-commit" ? "selected" : ""}>no-current-term-commit（关 §5.4.2）</option>
            <option value="stale-matched-idx" ${this.bug === "stale-matched-idx" ? "selected" : ""}>stale-matched-idx（ClickHouse #134150）</option>
            <option value="no-prevote" ${this.bug === "no-prevote" ? "selected" : ""}>no-prevote（孤岛任期风暴）</option>
          </select>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>确定性 Seed</span><span>丢包率 ${Math.round(this.dropRate * 100)}%</span></div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
            <input id="dst-seed" class="num-input" type="number" min="0" max="99999" value="${this.seed}"/>
            <input id="dst-drop" class="range-input" type="range" min="0" max="0.25" step="0.02" value="${this.dropRate}"/>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="btn-row">
            <button id="dst-hunt-btn" class="action-btn primary" type="button" ${this.hunting ? "disabled" : ""}>🚀 多 Seed 自动猎雷</button>
            <button id="dst-run-btn" class="action-btn" type="button">按当前 Seed 现跑</button>
            ${tr?.violated ? `<button id="dst-jump-vio" class="action-btn danger" type="button">直达违例帧</button>` : ""}
          </div>
          ${this.huntStatus ? `<div id="dst-hunt-box" class="hunt-progress ${this.huntCls}">${esc(this.huntStatus)}</div>` : ""}
        </div>
      `;

      $("controls-panel").querySelectorAll("[data-dst-py]").forEach((b) => {
        b.onclick = () => this.loadPythonPreset(b.dataset.dstPy);
      });
      $("dst-bug-sel").onchange = (e) => { this.bug = e.target.value; };
      $("dst-seed").onchange = (e) => { this.seed = Math.max(0, Number(e.target.value) || 0); };
      $("dst-drop").oninput = (e) => { this.dropRate = Number(e.target.value); this.render(); };
      $("dst-hunt-btn").onclick = () => { this.userRanBrowser = true; this.startBrowserHunt(); };
      $("dst-run-btn").onclick = () => this.runBrowserOnce(true);
      if ($("dst-jump-vio")) {
        $("dst-jump-vio").onclick = () => {
          stopPlayback();
          this.step = Math.max(0, steps.length - 1);
          this.render();
        };
      }

      $("explainer-panel").innerHTML = renderExplainer(
        "确定性仿真测试（DST）：把海森堡 Bug 锁进一颗整数种子",
        `<p>在真实集群里，ClickHouse Keeper <code>#134150</code> 那种「换主残留 <code>match_index</code> + 少数派分区提前提交 + 多数派新主覆写」的缺陷跑十万次压测也难复现；但在单线程虚拟时钟 DST 里，只要给一颗整数 Seed 就能 100% 字节级重放。</p>
         <p>你既可以回放仓库 <code>labs/mini-dst/mini_dst.py</code> 导出的真实反例，也可以直接在浏览器里点击「多 Seed 自动猎雷」现跑现抓。</p>`,
        "../18-verification-testing/",
        "DIST-18 分布式算法的验钞机"
      );
    },
    next() {
      const len = this.trace?.steps?.length || 0;
      if (this.step < len - 1) this.step++;
      else stopPlayback();
      this.render();
    },
    prev() {
      if (this.step > 0) this.step--;
      this.render();
    },
    seek(i) {
      this.step = i;
      this.render();
    },
    reset() {
      stopPlayback();
      this.step = 0;
      this.render();
    },
  };

  /* ========================================================================
     TAB 8: TLA+ 工业魔改反例播放器 · 真实 OpenJDK TLC 轨迹 (DIST-07/13/18)
     ======================================================================== */

  const tab7 = {
    specKey: "tikv-hibernate", // "tikv-hibernate" | "parallel-commits"
    mode: "buggy", // "safe" | "buggy"
    step: 0,
    fmtVal(v) {
      if (v === null || v === undefined) return "null";
      if (typeof v !== "object") return String(v);
      return JSON.stringify(v);
    },
    renderTiKVSvg(stateVars, violated) {
      const W = 430;
      const H = 225;
      let svg = "";
      const nodes = ["n1", "n2", "n3"];
      const xs = [78, 215, 352];
      const v = stateVars || {};
      const role = v.role || {};
      const alive = v.alive || {};
      const hib = v.hibernated || {};
      const logLen = v.logLen || {};
      const alarm = v.staleAlarm || {};
      const commitIdx = v.commitIdx || 0;

      // Top commit badge
      svg += svgText(W / 2, 22, `TiKV Multi-Raft Region · commitIdx = ${commitIdx}`, {
        size: 13,
        mono: true,
        weight: 700,
        fill: violated ? "var(--red-stroke)" : "var(--ink)",
      });

      // Links between n1-n2-n3
      svg += sketchLine(xs[0] + 40, 95, xs[1] - 40, 95, { stroke: "var(--paper-border)", width: 1.8, dashed: !alive.n1 || hib.n1 });
      svg += sketchLine(xs[1] + 40, 95, xs[2] - 40, 95, { stroke: "var(--paper-border)", width: 1.8, dashed: hib.n2 && hib.n3 });

      nodes.forEach((n, i) => {
        const x = xs[i];
        const y = 98;
        const isUp = alive[n] !== false;
        const isH = !!hib[n];
        const isL = role[n] === "Leader";
        const tone = !isUp ? "red" : isH ? "purple" : isL ? "amber" : "blue";

        svg += sketchRect(x - 54, y - 48, 108, 104, {
          seed: `tla-tk-${n}`,
          fill: toneVar(tone, "fill"),
          stroke: toneVar(tone, "stroke"),
          dashed: !isUp || isH,
          shadow: isUp,
        });
        svg += svgText(x, y - 26, `${n} · ${!isUp ? "CRASHED" : role[n] || "Follower"}`, {
          size: 11.5,
          mono: true,
          weight: 700,
          fill: toneVar(tone, "text"),
        });
        svg += svgText(x, y - 6, `logLen = ${logLen[n] ?? 0}`, { size: 12, mono: true, fill: toneVar(tone, "text") });
        const badgeTxt = !isUp ? "✖ 已宕机" : isH ? "Zzz 休眠静默" : alarm[n] ? "🔔 巡检唤醒" : "活跃心跳";
        svg += svgText(x, y + 18, badgeTxt, { size: 11.5, weight: 700, fill: !isUp ? "var(--red-stroke)" : isH ? "var(--purple-stroke)" : "var(--green-stroke)" });

        // Mini log slots inside bottom of node box
        for (let slot = 1; slot <= 2; slot++) {
          const has = (logLen[n] || 0) >= slot;
          const sx = x - 36 + (slot - 1) * 38;
          svg += sketchRect(sx, y + 28, 32, 18, {
            seed: `tla-tk-s-${n}-${slot}`,
            fill: has ? "var(--green-fill)" : "var(--paper-bg)",
            stroke: has ? "var(--green-stroke)" : "var(--paper-border)",
            rx: 4,
            width: 1.4,
          });
          svg += svgText(sx + 16, y + 41, has ? `#${slot}` : "空", { size: 10, mono: true, fill: has ? "var(--green-text)" : "var(--ink-muted)" });
        }
      });

      if (violated) {
        svg += sketchRect(24, 170, W - 48, 42, { seed: "tla-tk-v", fill: "var(--red-fill)", stroke: "var(--red-stroke)", shadow: true });
        svg += svgText(W / 2, 195, "HibernateSafety 击穿：主宕机后存活节点全休眠且仅 n2 有提交日志！", { size: 11.8, weight: 700, fill: "var(--red-text)" });
      }
      return wrapSvg(W, H, svg);
    },
    renderParallelCommitsSvg(stateVars, violated) {
      const W = 430;
      const H = 225;
      let svg = "";
      const v = stateVars || {};
      const intents = v.intents || {};
      const txnRec = v.txnRecord || "NONE";
      const clientRes = v.clientResult || "PENDING";
      const coordAlive = v.coordAlive !== false;

      // Coordinator
      svg += sketchRect(18, 22, 134, 62, {
        seed: "tla-pc-c",
        fill: coordAlive ? "var(--blue-fill)" : "var(--red-fill)",
        stroke: coordAlive ? "var(--blue-stroke)" : "var(--red-stroke)",
        dashed: !coordAlive,
        shadow: coordAlive,
      });
      svg += svgText(85, 46, "Coordinator", { size: 12.5, weight: 700, fill: coordAlive ? "var(--blue-text)" : "var(--red-text)" });
      svg += svgText(85, 66, coordAlive ? "在线协调" : "✖ 崩溃宕机", { size: 11, mono: true, fill: coordAlive ? "var(--blue-text)" : "var(--red-text)" });

      // Client Result Bubble
      const cTone = clientRes === "COMMITTED" ? "green" : clientRes === "ABORTED" ? "red" : "slate";
      svg += sketchRect(18, 108, 134, 54, {
        seed: "tla-pc-cl",
        fill: toneVar(cTone, "fill"),
        stroke: toneVar(cTone, "stroke"),
        shadow: true,
      });
      svg += svgText(85, 130, "Client 返回结果", { size: 11, fill: toneVar(cTone, "text") });
      svg += svgText(85, 149, clientRes, { size: 12.5, mono: true, weight: 700, fill: toneVar(cTone, "text") });

      // TxnRecord (STAGING / COMMITTED / ABORTED)
      const rTone = txnRec === "ABORTED" ? "red" : txnRec === "COMMITTED" ? "green" : txnRec === "STAGING" ? "amber" : "slate";
      svg += sketchRect(190, 22, 220, 62, {
        seed: "tla-pc-rec",
        fill: toneVar(rTone, "fill"),
        stroke: toneVar(rTone, "stroke"),
        shadow: true,
      });
      svg += svgText(300, 44, "TxnRecord 事务状态记录", { size: 11.5, fill: toneVar(rTone, "text") });
      svg += svgText(300, 66, txnRec, { size: 14, mono: true, weight: 700, fill: toneVar(rTone, "text") });

      // Intents W1, W2
      ["W1", "W2"].forEach((wk, i) => {
        const ix = 190 + i * 116;
        const st = intents[wk] || "EMPTY";
        const iTone = st === "WRITTEN" ? "teal" : "slate";
        svg += sketchRect(ix, 108, 104, 54, {
          seed: `tla-pc-${wk}`,
          fill: toneVar(iTone, "fill"),
          stroke: toneVar(iTone, "stroke"),
          shadow: st === "WRITTEN",
        });
        svg += svgText(ix + 52, 130, `Intent ${wk}`, { size: 11.5, weight: 700, fill: toneVar(iTone, "text") });
        svg += svgText(ix + 52, 149, st, { size: 11, mono: true, fill: toneVar(iTone, "text") });
      });

      // Arrows
      svg += sketchArrow(154, 50, 186, 50, { stroke: "var(--blue-stroke)", width: 1.8 });

      if (violated) {
        svg += sketchRect(18, 174, W - 36, 40, { seed: "tla-pc-v", fill: "var(--red-fill)", stroke: "var(--red-stroke)", shadow: true });
        svg += svgText(W / 2, 198, "AtomicCommitSafety 击穿：Client=COMMITTED 但 TxnRecord=ABORTED！", { size: 11.5, weight: 700, fill: "var(--red-text)" });
      }
      return wrapSvg(W, H, svg);
    },
    render() {
      const tla = appState.traces && appState.traces.tla ? appState.traces.tla : null;
      const item = tla ? tla[this.specKey] : null;

      $("stage-title").textContent = "TLA+ 工业魔改形式化验证与 TLC 反例播放器";
      $("stage-subtitle").textContent = item
        ? `${item.title}（${item.spec_file} · 真实 OpenJDK TLC 模型检测产物）`
        : "正在等待 ./data/traces.json 加载（若使用 file:// 打开请启动本地 HTTP 服务）";

      if (!item) {
        $("stage-header-extra").innerHTML = "";
        $("stage-host").innerHTML = `<div class="event-strip alert">未能加载 <code>./data/traces.json</code>。请在仓库根目录执行 <code>python3 -m http.server 8000</code> 后访问 <code>http://localhost:8000/playground/</code>。</div>`;
        setCaption("", false);
        setPlaybackUI(0, 1, false);
        return;
      }

      const isSafe = this.mode === "safe";
      const safeInfo = item.safe;
      const buggyInfo = item.buggy;
      const trace = buggyInfo.trace || [];
      this.step = Math.max(0, Math.min(this.step, Math.max(0, trace.length - 1)));
      const curStep = trace[this.step];
      const isFinalVio = !isSafe && this.step === trace.length - 1;

      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${isSafe ? "var(--green-stroke)" : "var(--red-stroke)"}">${isSafe ? `TLC PASS (${safeInfo.distinct_states} 状态)` : `TLC 反例 ${trace.length} 步`}</span>`;

      // Build TLA+ source lines with highlighting
      const srcLines = Array.isArray(item.source)
        ? item.source
        : String(item.source || "").split("\n");
      const hlStart = !isSafe && curStep && curStep.line_start ? curStep.line_start : -1;
      const hlEnd = !isSafe && curStep && curStep.line_end ? curStep.line_end : -1;
      const codeHtml = srcLines
        .map((ln, idx) => {
          const n = idx + 1;
          const active = hlStart > 0 && n >= hlStart && n <= hlEnd;
          return `<div class="tla-line ${active ? "active-line" : ""}" data-lnum="${n}"><span class="tla-lnum">${n}</span><span class="tla-ltext">${esc(ln)}</span></div>`;
        })
        .join("");

      let rightHtml = "";
      if (isSafe) {
        const guardsHtml = (item.guards || [])
          .map((g) => {
            if (g && typeof g === "object") {
              return `<div class="guard-item">✓ <code>${esc(g.name)}</code>：${esc(g.description)}</div>`;
            }
            return `<div class="guard-item">✓ <code>${esc(g)}</code></div>`;
          })
          .join("");
        rightHtml = `
          <div class="tla-diff-card">
            <div class="status-stamp ok" style="margin-bottom:8px">
              <span>OpenJDK TLC 全状态空间穷举通过</span>
              <span class="stamp-badge">0 VIOLATIONS</span>
            </div>
            <div class="metrics-grid">
              <div class="metric-box"><div class="metric-label">配置文件</div><div class="metric-val blue">${esc(safeInfo.config)}</div></div>
              <div class="metric-box"><div class="metric-label">生成总状态数</div><div class="metric-val green">${safeInfo.states_generated.toLocaleString()}</div></div>
              <div class="metric-box"><div class="metric-label">去重可达状态</div><div class="metric-val green">${safeInfo.distinct_states.toLocaleString()}</div></div>
              <div class="metric-box"><div class="metric-label">BFS 最大深度</div><div class="metric-val">${safeInfo.depth}</div></div>
            </div>
            <div class="guard-list">${guardsHtml}</div>
          </div>
          ${this.specKey === "tikv-hibernate" ? this.renderTiKVSvg({ alive: { n1: true, n2: true, n3: true }, role: { n1: "Leader", n2: "Follower", n3: "Follower" }, hibernated: { n1: true, n2: true, n3: true }, logLen: { n1: 2, n2: 2, n3: 2 }, commitIdx: 2, staleAlarm: { n1: false, n2: false, n3: false } }, false) : this.renderParallelCommitsSvg({ coordAlive: true, txnRecord: "COMMITTED", clientResult: "COMMITTED", intents: { W1: "WRITTEN", W2: "WRITTEN" } }, false)}
        `;
      } else {
        const visualSvg =
          this.specKey === "tikv-hibernate"
            ? this.renderTiKVSvg(curStep?.vars, isFinalVio)
            : this.renderParallelCommitsSvg(curStep?.vars, isFinalVio);
        const diffRows =
          curStep && curStep.diff && curStep.diff.length
            ? curStep.diff
                .map(
                  (d) =>
                    `<tr><td><strong>${esc(d.var)}</strong></td><td class="diff-before">${esc(this.fmtVal(d.before))}</td><td class="diff-after">${esc(this.fmtVal(d.after))}</td></tr>`
                )
                .join("")
            : `<tr><td colspan="3" style="color:var(--ink-muted)">初始态 Init（无前驱状态 Diff）</td></tr>`;

        rightHtml = `
          ${visualSvg}
          <div class="tla-diff-card">
            <div class="tla-action-pill">Step ${curStep?.num || 1}/${trace.length} · ${esc(curStep?.action || "")}${hlStart > 0 ? ` (L${hlStart}–L${hlEnd})` : ""}</div>
            <table class="diff-table">
              <thead><tr><th>状态变量</th><th>变更前</th><th>变更后</th></tr></thead>
              <tbody>${diffRows}</tbody>
            </table>
          </div>
        `;
      }

      $("stage-host").innerHTML = `
        <div class="tla-split">
          <div class="tla-code-pane">
            <div class="tla-code-head">
              <span>${esc(item.spec_file)}</span>
              <span>${isSafe ? esc(safeInfo.config) : esc(buggyInfo.config)}</span>
            </div>
            <div class="tla-code-scroll" id="tla-code-scroll">${codeHtml}</div>
          </div>
          <div class="tla-right-pane">${rightHtml}</div>
        </div>
      `;

      // Smoothly scroll highlighted TLA+ action line into view
      if (hlStart > 0) {
        const sc = $("tla-code-scroll");
        const activeEl = sc ? sc.querySelector(".active-line") : null;
        if (sc && activeEl) {
          const relTop = activeEl.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop;
          sc.scrollTop = Math.max(0, relTop - 80);
        }
      }

      setCaption(
        isSafe
          ? `安全护栏全开：TLC 已穷举全部 ${safeInfo.distinct_states.toLocaleString()} 个可达状态，证实安全不变量在任意并发交错下 100% 成立。`
          : `缺护栏反例第 ${this.step + 1}/${trace.length} 步：执行动作 ${curStep?.action}${isFinalVio ? ` → 击穿不变量 ${buggyInfo.violated_invariant}！` : ""}`,
        isFinalVio
      );
      setPlaybackUI(this.step, Math.max(1, trace.length), !isSafe);

      $("invariant-panel").innerHTML = renderStatusCard(
        isSafe ? "ok" : isFinalVio ? "violated" : "warn",
        isSafe ? "TLC 全状态空间安全" : isFinalVio ? `击穿 ${buggyInfo.violated_invariant}` : "正在回放 TLC 最短反例",
        isSafe ? "VERIFIED" : isFinalVio ? "VIOLATED" : `STEP ${this.step + 1}/${trace.length}`,
        [
          { label: "去重可达状态", val: (isSafe ? safeInfo : buggyInfo).distinct_states.toLocaleString(), cls: "blue" },
          { label: "生成总状态", val: (isSafe ? safeInfo : buggyInfo).states_generated.toLocaleString(), cls: "" },
          { label: "BFS 深度", val: String((isSafe ? safeInfo : buggyInfo).depth), cls: "" },
          { label: "目标不变量", val: buggyInfo.violated_invariant, cls: isSafe ? "green" : "red" },
        ]
      );
      if (!isSafe && isFinalVio) awardBadge("tlc_slayer");

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>工业魔改案例与护栏开关</span></div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>选择真实 TLA+ 规约</span></div>
          <div class="seg-control">
            <button class="seg-btn ${this.specKey === "tikv-hibernate" ? "active" : ""}" data-tla-spec="tikv-hibernate" type="button">TiKV Hibernated Regions</button>
            <button class="seg-btn ${this.specKey === "parallel-commits" ? "active" : ""}" data-tla-spec="parallel-commits" type="button">CockroachDB Parallel Commits</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>护栏配置切换</span></div>
          <div class="seg-control">
            <button class="seg-btn ${isSafe ? "active green-active" : ""}" data-tla-mode="safe" type="button">全护栏安全版 (PASS)</button>
            <button class="seg-btn ${!isSafe ? "active danger-active" : ""}" data-tla-mode="buggy" type="button">缺护栏缺陷版 (反例)</button>
          </div>
        </div>
        ${
          !isSafe
            ? `<div class="ctrl-group"><div class="btn-row"><button id="tla-jump-vio" class="action-btn danger" type="button">直达 TLC 违例终帧 (Step ${trace.length})</button></div></div>`
            : ""
        }
      `;

      $("controls-panel").querySelectorAll("[data-tla-spec]").forEach((b) => {
        b.onclick = () => {
          stopPlayback();
          this.specKey = b.dataset.tlaSpec;
          this.step = 0;
          this.render();
        };
      });
      $("controls-panel").querySelectorAll("[data-tla-mode]").forEach((b) => {
        b.onclick = () => {
          stopPlayback();
          this.mode = b.dataset.tlaMode;
          this.step = 0;
          this.render();
        };
      });
      if ($("tla-jump-vio")) {
        $("tla-jump-vio").onclick = () => {
          stopPlayback();
          this.step = trace.length - 1;
          this.render();
        };
      }

      $("explainer-panel").innerHTML = renderExplainer(
        "为什么工业魔改必须先过 TLA+ 验钞机？",
        `<p>${esc(item.summary)}</p>
         <p>右侧展示的所有状态数与反例轨迹均由仓库 <code>labs/tla/run_tlc.py --verify</code> 调用真实 OpenJDK + <code>tla2tools.jar</code> 运行生成并纳入 CI 持续校验。</p>`,
        this.specKey === "tikv-hibernate" ? "../07-raft-in-industry/" : "../13-distributed-transactions/",
        this.specKey === "tikv-hibernate" ? "DIST-07 TiKV 休眠魔改" : "DIST-13 Parallel Commits"
      );
    },
    next() {
      const trace = appState.traces?.tla?.[this.specKey]?.buggy?.trace || [];
      if (this.mode === "buggy" && this.step < trace.length - 1) this.step++;
      else stopPlayback();
      this.render();
    },
    prev() {
      if (this.step > 0) this.step--;
      this.render();
    },
    seek(i) {
      this.step = i;
      this.render();
    },
    reset() {
      stopPlayback();
      this.step = 0;
      this.render();
    },
  };

  /* ========================================================================
     TAB: 分布式事务四条岔路（DIST-13）——选一条哲学，亲眼看它的代价
     ======================================================================== */

  const tabTxn = {
    path: "percolator", // percolator | spanner | calvin | saga
    wanMs: 60, // cross-region RTT

    lanes() {
      return {
        percolator: {
          title: "岔路一 · Percolator / TiDB",
          sub: "单行原子写消灭有状态协调者（TSO + Primary Lock）",
          tone: "blue",
          flow: ["客户端取 start_ts (TSO)", "Prewrite 所有键（并行预写）", "Primary 单行 Commit 落盘 → 即判定生死", "Secondary 懒清理"],
          painTitle: "跨区 2 轮 WAN RTT，并保留写偏斜风险",
          pain: "标准 Percolator 串行『Prewrite→取 commit_ts→Primary Commit』，跨区硬吃 2 轮 WAN RTT（约 2× WAN）；且快照隔离只做写写冲突检测，会漏写偏斜（两个医生同时请假双双放行）。TiDB 用悲观锁 + Async Commit（max(min_commit_ts)）把提交压到 ≈1 轮 WAN。",
          latencyFactor: 2,
          latencyNote: "Async Commit 优化后 ≈ 1× WAN",
        },
        spanner: {
          title: "岔路二 · Spanner / CockroachDB",
          sub: "共识组托底 2PC + 时钟决定延迟上限",
          tone: "purple",
          flow: ["读写各分片（Paxos 组永不分区）", "协调者选 commit_ts", "Commit-Wait：睡到 TT.after(commit_ts)", "对外可见 → 全局无锁快照读"],
          painTitle: "用约 7ms 的 Commit-Wait 换外部一致性",
          pain: "Spanner 用原子钟 TrueTime 的不确定性区间（典型 ~7ms）换取『外部一致性』：提交后必须先睡到确定这个时刻已成为过去，才对外可见——跨区读写事务约 127ms。CockroachDB 用 HLC + Parallel Commits 把 60ms WAN 下跨区写压到 61ms。",
          latencyFactor: 1,
          latencyNote: "+ Commit-Wait ~7ms",
        },
        calvin: {
          title: "岔路三 · Calvin / FoundationDB",
          sub: "先定序消灭 2PC（或减少锁竞争）",
          tone: "green",
          flow: ["Sequencer 1 轮共识定死事务输入序", "各分片按同一序确定性执行", "无 2PC 投票、无死锁", "输出结果"],
          painTitle: "事务需预先声明读写集（或限制存活时长）",
          pain: "Calvin 把 2PC 那一轮跨区投票省掉，只用 1 轮共识定序（≈65ms），各分片照着同一全序确定性重放，天然无死锁。边界：事务必须『先知』自己要读写哪些 key。FoundationDB 则把冲突检测剥离成纯内存 Resolver，换取单域内极速、但硬限事务活不过 5 秒。",
          latencyFactor: 1,
          latencyNote: "1 轮共识定序 ≈ 65ms，之后零 2PC",
        },
        saga: {
          title: "岔路四 · Saga / TCC",
          sub: "跨异构服务放弃隔离性，用补偿回滚",
          tone: "amber",
          flow: ["正向短事务 T1: 下单", "T2: 扣库存", "T3: 调第三方支付", "失败 → 逆向补偿 C2: 回补库存"],
          painTitle: "放弃 ACID 中的『I』，由业务自己写补偿回滚",
          pain: "跨越支付、库存、航旅等外部服务的长链门锁不住，只能拆成一串本地短事务，失败时反向补偿（Saga）或先做资源预留（TCC）。隔离性没了，业务必须自己补『语义锁、全局幂等表、空回滚占位、防悬挂闸门』——脏写脏读要靠你兜住。",
          latencyFactor: 1.5,
          latencyNote: "每步本地提交，但回滚链长",
        },
      }[this.path];
    },

    render() {
      const cfg = this.lanes();
      const W = 780, H = 440;
      let svg = "";

      // Four path selector tiles
      const paths = [
        ["percolator", "Percolator/TiDB", "TSO+Primary Lock", "blue"],
        ["spanner", "Spanner/Cockroach", "TrueTime+共识2PC", "purple"],
        ["calvin", "Calvin/FDB", "先定序 零2PC", "green"],
        ["saga", "Saga/TCC", "补偿 弃隔离", "amber"],
      ];
      paths.forEach(([id, nm, tag, tone], i) => {
        const px = 40 + i * 182;
        const active = this.path === id;
        svg += sketchRect(px, 26, 168, 66, { seed: `txn-p-${id}`, fill: active ? toneVar(tone, "fill") : "var(--paper-card)", stroke: toneVar(tone, "stroke"), width: active ? 2.6 : 1.8, shadow: active });
        svg += svgText(px + 84, 52, nm, { size: 11.5, weight: 700, fill: active ? toneVar(tone, "text") : "var(--ink)" });
        svg += svgText(px + 84, 74, tag, { size: 9, mono: true, fill: "var(--ink-muted)" });
        svg += `<g class="txn-hit" data-txn="${id}" style="cursor:pointer"><rect x="${px}" y="26" width="168" height="66" fill="transparent"/></g>`;
      });

      // Flow lanes
      const fy = 120;
      cfg.flow.forEach((step, i) => {
        const lx = 70, lw = 620, ly = fy + i * 54;
        const isComp = this.path === "saga" && i === 3;
        const tone = isComp ? "red" : cfg.tone;
        svg += sketchRect(lx, ly, lw, 40, { seed: `txn-f-${i}`, fill: toneVar(tone, "fill"), stroke: toneVar(tone, "stroke"), width: 2, rx: 8 });
        svg += svgText(lx + 18, ly + 25, step, { anchor: "start", size: 12, weight: 650, fill: toneVar(tone, "text") });
        if (i < cfg.flow.length - 1) {
          svg += sketchArrow(110, ly + 40, 110, ly + 54, { seed: `txn-a-${i}`, stroke: "var(--ink-muted)", width: 1.6, single: true });
        }
      });

      // Latency / pain banner
      const lat = Math.round(this.wanMs * cfg.latencyFactor);
      svg += `<g><rect x="70" y="${fy + cfg.flow.length * 54 + 8}" width="620" height="34" rx="8" fill="${toneVar(cfg.tone, "fill")}" stroke="${toneVar(cfg.tone, "stroke")}" stroke-width="2.2"/>`;
      svg += svgText(380, fy + cfg.flow.length * 54 + 30, `跨区提交延迟 ≈ ${lat} ms（WAN RTT=${this.wanMs}ms） · ${cfg.latencyNote}`, { size: 11.5, weight: 700, fill: toneVar(cfg.tone, "text") });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(`${cfg.painTitle} —— ${cfg.pain}`, false);
      setPlaybackUI(0, 0, false);
      $("stage-title").textContent = "分布式事务的四条岔路：每种哲学都标好了它的价格";
      $("stage-subtitle").textContent = "点上方四张卡片切换流派，调 WAN RTT 看延迟账单；底部红/黄字是这条路必须吞下的代价";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${toneVar(cfg.tone, "stroke")}">${esc(cfg.title.split(" · ")[1])}</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        "ok",
        "事务哲学与代价",
        cfg.title.split(" · ")[1].split("/")[0],
        [
          { label: "流派", val: cfg.title.split(" · ")[1], cls: cfg.tone },
          { label: "跨区提交", val: `≈ ${lat} ms`, cls: "blue" },
          { label: "一致性强度", val: this.path === "saga" ? "最终一致（弃 I）" : this.path === "percolator" ? "快照隔离（漏写偏斜）" : this.path === "calvin" ? "可串行化（需声明读写集）" : "外部一致性", cls: "amber" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>延迟沙盘</span></div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>跨区 WAN RTT = <strong>${this.wanMs} ms</strong></span></div>
          <input class="ctrl-slider" type="range" min="1" max="150" step="1" value="${this.wanMs}" data-txn-rtt />
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>点上方四张卡片切换流派，或：</span></div>
          <div class="btn-row">
            <button class="action-btn" data-txn-pre="percolator" type="button">Percolator</button>
            <button class="action-btn" data-txn-pre="spanner" type="button">Spanner</button>
            <button class="action-btn" data-txn-pre="calvin" type="button">Calvin</button>
            <button class="action-btn" data-txn-pre="saga" type="button">Saga</button>
          </div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "四条岔路的根本分歧是什么？",
        `<p>2PC + 两阶段锁一遇上跨地域延迟和高争用热键就会在协调者阻塞与锁等待中熄火。四条路是四种破局哲学：</p>
         <ul>
           <li><strong>Percolator</strong>：把提交生死折叠进 Primary Key 一行原子写，干掉有状态协调者——偏「去中心提交」。</li>
           <li><strong>Spanner</strong>：保留 2PC 骨架但把参与者换成 Paxos 组，再用原子钟时间换无锁读与外部一致——偏「时钟换确定」。</li>
           <li><strong>Calvin</strong>：先用 1 轮共识定死输入序再确定性执行，直接避开 2PC——偏「先定序」。</li>
           <li><strong>Saga</strong>：承认跨系统锁不住，干脆放弃隔离性换可用，用补偿状态机兜最终一致——偏「放手」。</li>
         </ul>`,
        "../13-distributed-transactions/",
        "DIST-13 分布式事务的四条岔路"
      );

      $("controls-panel").querySelector("[data-txn-rtt]").oninput = (e) => { this.wanMs = Number(e.target.value); this.render(); };
      $("controls-panel").querySelectorAll("[data-txn-pre]").forEach((b) => { b.onclick = () => { this.path = b.dataset.txnPre; this.render(); }; });
      $("stage-host").querySelectorAll("[data-txn]").forEach((g) => { g.onclick = () => { this.path = g.dataset.txn; this.render(); }; });
    },
    next() {}, prev() {}, seek() {},
    reset() { stopPlayback(); this.wanMs = 60; this.render(); },
  };

  /* ========================================================================
     TAB: 亚稳态故障雪崩（DIST-23）——协议全对，系统照样崩给你看
     ======================================================================== */

  const tabMetastable = {
    guard: false,
    step: 0,
    getFrames() {
      const base = [
        {
          tag: "① 稳态：绿色畅通",
          t: "负载 < 服务容量，一切正常",
          desc: "请求按 SLA 走完。无论有没有护栏，系统都健康——亚稳态的可怕之处在于，它在一次普通抖动后才露出獠牙。",
          load: 45, queue: 8, retry: 2, throughput: 95, health: "ok",
        },
        {
          tag: "② 抖动：一次 GC / 慢查询 / 网络闪断",
          t: "服务延迟突然拉高",
          desc: "触发点很小（一次 Full GC、一条慢 SQL、一次跨区闪断），延迟从 20ms 跳到 400ms。关键问题不是这次抖动，而是下游的反应。",
          load: 62, queue: 30, retry: 18, throughput: 70, health: "warn",
        },
        {
          tag: "③ 自维持恶性循环",
          t: "重试风暴 → 队列堆积 → 更慢 → 更多重试",
          desc: "客户端超时后无脑重试，瞬时流量翻倍；队列和服务线程被塞满，处理更慢，更多请求超时重试……系统被『卡』在高负载低产出的均衡里，即便最初的刺拔掉了也回不去——这就是亚稳态。",
          load: 95, queue: 92, retry: 78, throughput: 25, health: "danger",
        },
        {
          tag: "④ 崩溃拐点：goodput 趋近 0",
          t: "服务名义在跑、有效产出近 0",
          desc: "队列溢出、连接池耗尽、级联超时，产出的有效结果接近 0。多次公开事故根源是这套自维持循环而非协议 bug——每个组件都『正确』，合在一起却雪崩。",
          load: 100, queue: 100, retry: 100, throughput: 4, health: "danger",
        },
      ];
      const guarded = [
        base[0],
        base[1],
        {
          tag: "③ 护栏介入：限并发 + 退避 + 弃载",
          t: "把放回系统的流量按在容量之下",
          desc: "自适应并发上限只放进 N 个在途请求，多的一律快速失败；重试带指数退避与抖动、吃重试预算；过载时主动弃载保住关键路径。允许少量失败，换系统不失控。",
          load: 62, queue: 34, retry: 10, throughput: 82, health: "warn",
        },
        {
          tag: "④ 自愈：队列清空回到健康均衡",
          t: "抖动过后系统自己爬回稳态",
          desc: "因为放回系统的流量被持续按在容量之下，队列有排空机会；排空后延迟回落、重试停止，自己回到 ① 的绿色稳态。同样抖动，崩 vs 自愈，差别只在闭环反馈控制。",
          load: 48, queue: 10, retry: 3, throughput: 94, health: "ok",
        },
      ];
      return this.guard ? guarded : base;
    },

    render() {
      const frames = this.getFrames();
      this.step = Math.max(0, Math.min(this.step, frames.length - 1));
      const f = frames[this.step];
      const W = 780, H = 440;
      const tone = f.health === "ok" ? "green" : f.health === "warn" ? "amber" : "red";
      let svg = "";

      const bars = [["负载", f.load], ["队列堆积", f.queue], ["重试放大", f.retry], ["有效吞吐", f.throughput]];
      bars.forEach(([nm, val], i) => {
        const bx = 90 + i * 168;
        const bh = Math.max(4, (val / 100) * 220);
        const by = 320 - bh;
        const btone = nm === "有效吞吐" ? (val > 60 ? "green" : val > 30 ? "amber" : "red") : val > 70 ? "red" : val > 35 ? "amber" : "green";
        svg += sketchRect(bx, by, 84, bh, { seed: `ms-b-${i}-${this.step}`, fill: toneVar(btone, "fill"), stroke: toneVar(btone, "stroke"), width: 2, rx: 6 });
        svg += svgText(bx + 42, by - 10, `${val}%`, { size: 11.5, mono: true, weight: 700, fill: toneVar(btone, "text") });
        svg += svgText(bx + 42, 340, nm, { size: 10.5, fill: "var(--ink-muted)" });
      });

      if (f.health === "danger" && !this.guard) {
        svg += `<g><rect x="286" y="30" width="208" height="30" rx="8" fill="var(--red-fill)" stroke="var(--red-stroke)" stroke-width="2.2"/><text x="390" y="50" text-anchor="middle" font-size="12" font-weight="800" fill="var(--red-stroke)">🔥 亚稳态自维持循环</text></g>`;
      }
      if (this.guard && this.step === 2) {
        svg += `<g><rect x="280" y="30" width="220" height="30" rx="8" fill="var(--green-fill)" stroke="var(--green-stroke)" stroke-width="2.2"/><text x="390" y="50" text-anchor="middle" font-size="12" font-weight="800" fill="var(--green-stroke)">🛡 限并发 + 退避 + 弃载</text></g>`;
      }

      svg += `<g><rect x="${W / 2 - 300}" y="${H - 46}" width="600" height="34" rx="9" fill="${toneVar(tone, "fill")}" stroke="${toneVar(tone, "stroke")}" stroke-width="2.2"/>`;
      svg += svgText(W / 2, H - 24, f.t, { size: 12, weight: 700, fill: toneVar(tone, "text") });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(f.desc, f.health === "danger");
      setPlaybackUI(this.step, frames.length, true);
      $("stage-title").textContent = "亚稳态故障：协议完全正确，系统照样自维持雪崩";
      $("stage-subtitle").textContent = this.guard ? "模式：带护栏（限并发/退避/弃载）——看同样的抖动如何自愈" : "模式：无护栏（超时即重试）——看一次小抖动如何锁死集群";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${toneVar(tone, "stroke")}">${esc(f.tag.split("：")[0])}</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        f.health,
        "亚稳态 / 过载控制",
        this.guard ? "护栏 ON" : "护栏 OFF",
        [
          { label: "有效吞吐", val: `${f.throughput}%`, cls: f.throughput > 60 ? "green" : "red" },
          { label: "队列堆积", val: `${f.queue}%`, cls: f.queue > 60 ? "red" : "amber" },
          { label: "重试放大", val: `${f.retry}%`, cls: f.retry > 40 ? "red" : "" },
          { label: "状态", val: f.health === "ok" ? "稳态" : f.health === "warn" ? "亚健康" : "亚稳态陷阱", cls: f.health === "ok" ? "green" : "red" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>对照实验</span></div>
        <div class="ctrl-group">
          <div class="seg-control">
            <button class="seg-btn ${!this.guard ? "active danger-active" : ""}" data-ms-guard="0" type="button">无护栏（超时重试）</button>
            <button class="seg-btn ${this.guard ? "active green-active" : ""}" data-ms-guard="1" type="button">带护栏（限流/弃载）</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>跳到关键帧</span></div>
          <div class="btn-row">
            <button class="action-btn" data-ms-jump="2" type="button">③ 自维持循环</button>
            <button class="action-btn ${this.guard ? "" : "danger"}" data-ms-jump="3" type="button">④ ${this.guard ? "自愈回稳" : "崩溃拐点"}</button>
          </div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "为什么协议全对，系统照样崩？",
        `<p>亚稳态（metastable failure）指系统被卡进一个『高负载、低产出』的自维持均衡：触发点可能很小，但<strong>反馈回路</strong>（重试风暴、排队、资源耗尽）让它在触发条件消失后仍回不去。每个组件的协议都无可指摘，合在一起却雪崩。</p>
         <ul>
           <li><strong>破法不是更快，而是控制放回系统的流量</strong>：自适应并发上限、带抖动的指数退避、重试预算、过载弃载。</li>
           <li><strong>残酷之处</strong>：重启服务往往不够，因为负载还在门口等着——必须把入口流量按到容量之下才有排空机会。</li>
           <li><strong>工业锚点</strong>：Google adaptive throttling、Netflix 并发限制器、Amazon shuffle sharding 与 token bucket，都在不同位置掐断这条自维持回路。</li>
         </ul>`,
        "../23-metastable-overload-control/",
        "DIST-23 亚稳态与背压控制"
      );

      $("controls-panel").querySelectorAll("[data-ms-guard]").forEach((b) => {
        b.onclick = () => { stopPlayback(); this.guard = b.dataset.msGuard === "1"; this.step = 0; this.render(); };
      });
      $("controls-panel").querySelectorAll("[data-ms-jump]").forEach((b) => {
        b.onclick = () => { stopPlayback(); this.step = Number(b.dataset.msJump); this.render(); };
      });
    },
    next() { const len = this.getFrames().length; if (this.step < len - 1) this.step++; else stopPlayback(); this.render(); },
    prev() { if (this.step > 0) this.step--; this.render(); },
    seek(i) { this.step = i; this.render(); },
    reset() { stopPlayback(); this.step = 0; this.render(); },
  };

  /* ========================================================================
     TAB: 物理时钟与 TrueTime（DIST-02）——把『现在』变成一个区间
     ======================================================================== */

  const tabClock2 = {
    offsetMs: 7,
    mode: "truetime", // "ntp" | "truetime"

    render() {
      const W = 780, H = 440;
      const eps = this.offsetMs;
      const isTT = this.mode === "truetime";
      let svg = "";

      const axY = 138;
      svg += sketchLine(60, axY, W - 50, axY, { seed: "tt-axis", stroke: "var(--ink)", width: 2, single: true });
      svg += svgText(W - 46, axY - 12, "真实时间 →", { anchor: "end", size: 11, mono: true, fill: "var(--ink-muted)" });
      const tx = (ms) => 120 + (ms / 30) * 620;
      for (let m = 0; m <= 30; m += 5) {
        svg += svgText(tx(m), axY + 24, `${m}ms`, { size: 9.5, mono: true, fill: "var(--ink-muted)" });
        svg += sketchLine(tx(m), axY - 5, tx(m), axY + 5, { seed: `tt-tk-${m}`, stroke: "var(--paper-border)", width: 1.4, single: true });
      }

      const commitTs = 14;
      if (!isTT) {
        svg += sketchCircle(tx(commitTs), axY, 9, { seed: "tt-ntp", fill: "var(--blue-fill)", stroke: "var(--blue-stroke)", width: 2.2, shadow: true });
        svg += svgText(tx(commitTs), axY - 22, "NTP 报时是『一个点』，误差方向未知", { size: 11, fill: "var(--blue-stroke)", weight: 700 });
        svg += svgText(tx(commitTs), axY + 46, "想确定『这一刻已过去』？只能靠信仰", { size: 10, mono: true, fill: "var(--red-stroke)" });
      } else {
        const e = Math.max(0, commitTs - eps), l = Math.min(30, commitTs + eps);
        svg += sketchLine(tx(e), axY, tx(l), axY, { seed: "tt-span", stroke: "var(--purple-stroke)", width: 7, single: true });
        svg += sketchCircle(tx(e), axY, 8, { seed: "tt-e", fill: "var(--purple-fill)", stroke: "var(--purple-stroke)", width: 2 });
        svg += sketchCircle(tx(l), axY, 8, { seed: "tt-l", fill: "var(--purple-fill)", stroke: "var(--purple-stroke)", width: 2 });
        svg += svgText(tx(commitTs), axY - 24, `TrueTime 是区间 [${e.toFixed(0)}, ${l.toFixed(0)}]ms，宽 ±ε = ${eps}ms`, { size: 11, weight: 700, fill: "var(--purple-stroke)" });
        const cwX2 = tx(l);
        svg += sketchLine(tx(commitTs), axY + 44, cwX2, axY + 44, { seed: "tt-cw", stroke: "var(--amber-stroke)", width: 2.4, dashed: "5 3" });
        svg += svgText((tx(commitTs) + cwX2) / 2, axY + 62, `Commit-Wait ≈ ${(l - commitTs + eps).toFixed(0)}ms`, { size: 10.5, mono: true, weight: 700, fill: "var(--amber-stroke)" });
      }

      svg += sketchRect(70, 246, 640, 138, { seed: "tt-card", fill: isTT ? "var(--purple-fill)" : "var(--blue-fill)", stroke: isTT ? "var(--purple-stroke)" : "var(--blue-stroke)", width: 2.2, shadow: true });
      const title = isTT ? "Spanner 的觉悟：不追求精确时钟，追求『有界的未知』" : "NTP 的困境：毫秒级漂移，误差方向还不可知";
      const body = isTT
        ? "原子钟 + GPS 也给不了零误差。TrueTime 干脆承认这点，返回区间 TT.now()=[earliest, latest]。Spanner 提交后多睡一个 Commit-Wait，直到 TT.after(commit_ts) 为真（真实时间一定越过了提交点）才对外可见——用 ≈7ms 的等待换来『外部一致性』：任何后开始的读都看不到旧值。"
        : "普通 NTP 每天漂移几十上百毫秒，且报单个时间点，你无法回答『这件事是否一定早于那件』。把它当全局时序依据，跨节点比大小不可靠——所以需要逻辑时钟（DIST-01）或 TrueTime 区间（本章）。";
      svg += svgText(100, 282, title, { anchor: "start", size: 13, weight: 800, fill: isTT ? "var(--purple-text)" : "var(--blue-text)" });
      const wrapped = body.match(/.{1,36}/g) || [body];
      wrapped.forEach((ln, i) => { svg += svgText(100, 310 + i * 24, ln, { anchor: "start", size: 11, weight: 600, fill: "var(--ink)" }); });

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(
        isTT
          ? "拨大 ε，Commit-Wait 立刻变长——时钟越『不精确』，外部一致性的延迟税越高。Spanner 用原子钟把 ε 压到 ~7ms，这正是它敢承诺全局一致的底气，也是它的延迟上限。"
          : "切到 TrueTime：与其假装时钟精确，不如诚实返回一个『真实时间必在其中』的区间，再用等待换取全局可比的因果。",
        false
      );
      setPlaybackUI(0, 0, false);
      $("stage-title").textContent = "物理时钟与 TrueTime：把『现在』当成诚实的不确定区间";
      $("stage-subtitle").textContent = "TrueTime 不消灭时钟误差，而用区间 + Commit-Wait 把误差换成可计算的外部一致性";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${isTT ? "var(--purple-stroke)" : "var(--blue-stroke)"}">${isTT ? "TrueTime 区间" : "NTP 单点"}</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        isTT ? "ok" : "warn",
        "时钟模型与一致性",
        isTT ? "区间 + 等待" : "单点 + 信仰",
        [
          { label: "时钟源", val: isTT ? "TrueTime（原子钟+GPS）" : "NTP（网络校时）", cls: "blue" },
          { label: "不确定性 ε", val: `±${this.offsetMs} ms`, cls: this.offsetMs > 15 ? "red" : "amber" },
          { label: "Commit-Wait", val: isTT ? `≈ ${this.offsetMs} ms` : "无法保证", cls: isTT ? "green" : "red" },
          { label: "换来的是", val: isTT ? "外部一致性 + 无锁快照读" : "跨节点时序不可靠", cls: isTT ? "green" : "red" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>时钟模型</span></div>
        <div class="ctrl-group">
          <div class="seg-control">
            <button class="seg-btn ${!isTT ? "active danger-active" : ""}" data-tt-m="ntp" type="button">NTP 单点</button>
            <button class="seg-btn ${isTT ? "active green-active" : ""}" data-tt-m="truetime" type="button">TrueTime 区间</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>不确定性 ε = <strong>${this.offsetMs} ms</strong>（Spanner 典型 ~7ms）</span></div>
          <input class="ctrl-slider" type="range" min="1" max="15" step="1" value="${this.offsetMs}" data-tt-eps ${isTT ? "" : "disabled"} />
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "为什么 TrueTime 是时钟工程的范式转换？",
        `<p>分布式系统一直想要『全局一致的现在』。NTP 给单点估计、误差方向未知，跨节点比大小不可靠；逻辑时钟能给因果序却映射不回物理时间。</p>
         <ul>
           <li><strong>TrueTime 的破局</strong>：不再假装精确，而是返回「真实时间必落其中」的区间。这层诚实的『有界未知』，才是 Spanner 敢承诺外部一致性的根基。</li>
           <li><strong>代价是等待</strong>：每次提交睡到区间越过提交点（Commit-Wait ≈ ε）。ε 越小等待越短——所以 Spanner 不惜上原子钟和 GPS 把 ε 压到几毫秒。</li>
           <li><strong>CockroachDB 平替</strong>：没原子钟就用混合逻辑时钟 HLC 逼近，代价是极小概率的时间回退风险。</li>
         </ul>`,
        "../02-physical-clocks-hlc/",
        "DIST-02 物理时钟、TrueTime 与 HLC"
      );

      $("controls-panel").querySelectorAll("[data-tt-m]").forEach((b) => { b.onclick = () => { this.mode = b.dataset.ttM; this.render(); }; });
      const epsS = $("controls-panel").querySelector("[data-tt-eps]");
      if (epsS) epsS.oninput = (e) => { this.offsetMs = Number(e.target.value); this.render(); };
    },
    next() {}, prev() {}, seek() {},
    reset() { stopPlayback(); this.offsetMs = 7; this.render(); },
  };

  /* ========================================================================
     TAB: Flexible Paxos（DIST-08）——多数派可以不对称
     ======================================================================== */

  const tabFlex = {
    N: 5, q1: 4, q2: 2, // phase1 quorum, phase2 quorum; classic majority = 3,3
    valid() { return this.q1 + this.q2 > this.N; },
    render() {
      const W = 780, H = 440;
      const N = this.N, q1 = this.q1, q2 = this.q2;
      const ok = this.valid();
      const names = ["A", "B", "C", "D", "E", "F", "G"].slice(0, N);
      let svg = "";

      // N acceptors in a row; color first q1 as phase1, last q2 as phase2 sets
      const startX = 90, spacing = (620 - 0) / Math.max(1, N - 1);
      names.forEach((nm, i) => {
        const x = startX + i * spacing;
        const inQ1 = i < q1;
        const inQ2 = i >= N - q2;
        const both = inQ1 && inQ2;
        const tone = both ? "amber" : inQ1 ? "blue" : inQ2 ? "green" : "slate";
        svg += sketchCircle(x, 130, 28, { seed: `fl-n-${i}`, fill: toneVar(tone, "fill"), stroke: toneVar(tone, "stroke"), width: inQ1 || inQ2 ? 2.6 : 2, dashed: !inQ1 && !inQ2, shadow: inQ1 || inQ2 });
        svg += svgText(x, 134, nm, { size: 14, weight: 700, fill: "var(--ink)" });
        svg += svgText(x, 172, both ? "两相交集" : inQ1 ? "Phase1" : inQ2 ? "Phase2" : "—", { size: 9.5, mono: true, fill: both ? "var(--amber-stroke)" : "var(--ink-muted)" });
      });

      // explanation verdict
      const need = this.N - this.q1 + 1;
      const verdict = ok
        ? `✓ q1+q2=${q1}+${q2}=${q1 + q2} > N=${N}：两个法定组必相交，安全成立 —— 法定人数不必相等`
        : `✗ q1+q2=${q1 + q2} ≤ N=${N}：两相法定组可能完全错开，两个值各自当选，安全破坏`;
      const vtone = ok ? "green" : "red";

      svg += sketchRect(88, 216, 610, 108, { seed: "fl-card", fill: toneVar(vtone, "fill"), stroke: toneVar(vtone, "stroke"), width: 2.2, shadow: true });
      svg += svgText(W / 2, 250, `Phase1(读旧值)=${q1}  ·  Phase2(写新值)=${q2}  ·  经典多数派 = ⌊N/2⌋+1 = ${Math.floor(N / 2) + 1}`, { size: 12.5, mono: true, weight: 700, fill: toneVar(vtone, "text") });
      svg += svgText(W / 2, 282, verdict, { size: 12, weight: 700, fill: toneVar(vtone, "text") });
      svg += svgText(W / 2, 306, "Flexible Paxos：只要 q1+q2>N，Phase1 和 Phase2 可以用不同大小的法定组", { size: 11, mono: true, fill: "var(--ink-muted)" });

      svg += `<g><rect x="${W / 2 - 300}" y="${H - 46}" width="600" height="34" rx="9" fill="${toneVar(vtone, "fill")}" stroke="${toneVar(vtone, "stroke")}" stroke-width="2.2"/>`;
      svg += svgText(W / 2, H - 24, ok ? "可调小 q2 让写更便宜（读贵写便宜），或大 q2 调写贵读便宜" : "把 q1/q2 调回满足 q1+q2>N 才安全", { size: 12, weight: 700, fill: toneVar(vtone, "text") });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(
        ok
          ? "蓝=Phase1 法定组、绿=Phase2 法定组、琥珀=强制交集。只要两组的并集覆盖了 N+1 个『席位计数』，任意两个法定组就必相交——后一次的读一定能撞见前一次的写。"
          : "把法定组调得太小，两个不同法定组可能完全错开：同一个 Paxos 实例里两个值都被多数派『当选』——脑裂。这就是多数派存在的根本原因。",
        !ok
      );
      setPlaybackUI(0, 0, false);
      $("stage-title").textContent = "Flexible Paxos：法定人数可以不对称，只要 q1+q2>N";
      $("stage-subtitle").textContent = "拖 q1/q2，看 Phase1 与 Phase2 法定组的交集如何决定安全性，以及读写成本的此消彼长";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${ok ? "var(--green-stroke)" : "var(--red-stroke)"}">q1+q2 ${q1 + q2 > N ? ">" : "≤"} N</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        ok ? "ok" : "violated",
        "法定组交集（Safety）",
        ok ? "相交" : "错开",
        [
          { label: "N（接受者）", val: String(N), cls: "blue" },
          { label: "q1 / q2", val: `${q1} / ${q2}`, cls: "amber" },
          { label: "q1+q2 vs N", val: `${q1 + q2} ${q1 + q2 > N ? ">" : "≤"} ${N}`, cls: ok ? "green" : "red" },
          { label: "读写成本", val: `读 q1=${q1} · 写 q2=${q2}`, cls: "" },
        ]
      );

      const sld = (k, v) => `<div class="ctrl-group"><div class="ctrl-label"><span>${k} = <strong>${v}</strong></span></div><input class="ctrl-slider" type="range" min="1" max="${N}" step="1" value="${v}" data-fl="${k}" /></div>`;
      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>法定组滑块</span></div>
        <div class="ctrl-group"><div class="ctrl-label"><span>节点数 N = <strong>${N}</strong></span></div><input class="ctrl-slider" type="range" min="3" max="7" step="2" value="${N}" data-fl="N" /></div>
        ${sld("q1", q1)}${sld("q2", q2)}
        <div class="ctrl-group"><div class="ctrl-label"><span>典型配置</span></div>
          <div class="btn-row">
            <button class="action-btn" data-fl-pre="${N},${Math.floor(N / 2) + 1},${Math.floor(N / 2) + 1}" type="button">经典多数派</button>
            <button class="action-btn" data-fl-pre="${N},${N},1" type="button">写最便宜(q2=1)</button>
          </div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "Flexible Paxos 为什么能解放性能？",
        `<p>经典 Paxos 要求两阶段都是多数派（⌊N/2⌋+1）。但仔细看不难发现：Phase1（读旧值）和 Phase2（写新值）其实只需要<strong>相交</strong>，并不需要各自过半。Flexible Paxos 证明：只要 <code>q1+q2 &gt; N</code>，两者可用不同法定组。</p>
         <ul>
           <li><strong>读写不对称优化</strong>：读多写少的系统把 q2 调小、q1 调大（如 N, N, 1）——写只需 1 个应答，读才要全量。</li>
           <li><strong>代价</strong>：故障切换时读 Phase1 更贵；这是拿一种成本换另一种成本的显式杆杠，云原生存储跨 AZ 常这么配。</li>
           <li><strong>同族思想</strong>：存算分离的 Shared Log（CORFU 系）与 Flexible 法定组，一起把『写路径最优化』做成云存储共识的卡位战。</li>
         </ul>`,
        "../08-flexible-quorum-shared-log/",
        "DIST-08 Flexible Paxos 与 Shared Log"
      );

      $("controls-panel").querySelectorAll("[data-fl]").forEach((s) => {
        s.oninput = (e) => {
          const k = e.target.dataset.fl;
          this[k] = Number(e.target.value);
          if (this.q1 > this.N) this.q1 = this.N;
          if (this.q2 > this.N) this.q2 = this.N;
          this.render();
        };
      });
      $("controls-panel").querySelectorAll("[data-fl-pre]").forEach((b) => {
        b.onclick = () => { const [n, a, c] = b.dataset.flPre.split(",").map(Number); this.N = n; this.q1 = a; this.q2 = Math.min(c, n); this.render(); };
      });
    },
    next() {}, prev() {}, seek() {},
    reset() { stopPlayback(); this.N = 5; this.q1 = 4; this.q2 = 2; this.render(); },
  };

  /* ========================================================================
     TAB: DRF 主资源公平（DIST-22）——不要一种资源喂饱、另一种饿死
     ======================================================================== */

  const tabDrf = {
    jobs: [
      { name: "训练 A", cpu: 1, gpu: 4, tone: "blue" },
      { name: "推理 B", cpu: 2, gpu: 1, tone: "green" },
      { name: "预处理 C", cpu: 4, gpu: 1, tone: "amber" },
    ],
    render() {
      const W = 780, H = 440;
      const cap = { cpu: 18, gpu: 18 };
      // Greedy DRF: repeatedly give a slot to the job with the lowest dominant share.
      const jobs = this.jobs.map((j) => ({ ...j, n: 0, cpu: 0, gpu: 0 }));
      const capTotal = cap.cpu + cap.gpu;
      for (let iter = 0; iter < 60; iter++) {
        let best = null, bestShare = Infinity;
        for (const j of jobs) {
          if (j.cpu + j.cpu > cap.cpu || j.gpu + j.gpu > cap.gpu) continue;
          const domShare = Math.max((j.cpu + j.cpu0 || j.cpu) / cap.cpu, (j.gpu + j.gpu0 || j.gpu) / cap.gpu);
          const dom = Math.max(j.cpu / cap.cpu, j.gpu / cap.gpu);
          if (dom < bestShare) { bestShare = dom; best = j; }
        }
        if (!best) break;
        best.n++; best.cpu += this.jobs.find((x) => x.name === best.name).cpu; best.gpu += this.jobs.find((x) => x.name === best.name).gpu;
      }
      const usedCpu = jobs.reduce((s, j) => s + j.cpu, 0);
      const usedGpu = jobs.reduce((s, j) => s + j.gpu, 0);

      let svg = "";
      // capacity bars
      svg += sketchRect(60, 40, 300, 40, { seed: "drf-cap-cpu", fill: "var(--paper-card)", stroke: "var(--ink)" });
      svg += svgText(210, 65, `CPU 容量 ${cap.cpu} 核`, { size: 11, mono: true, weight: 700, fill: "var(--ink)" });
      svg += sketchRect(60, 92, 300, 40, { seed: "drf-cap-gpu", fill: "var(--paper-card)", stroke: "var(--ink)" });
      svg += svgText(210, 117, `GPU 容量 ${cap.gpu} 卡`, { size: 11, mono: true, weight: 700, fill: "var(--ink)" });

      svg += svgText(60, 170, "各作业拿到的份数（每份 = 一份 CPU + 一份 GPU 配比）", { anchor: "start", size: 12, hand: true, weight: 700 });

      jobs.forEach((j, i) => {
        const y = 196 + i * 76;
        const dom = Math.max(j.cpu / cap.cpu, j.gpu / cap.gpu);
        svg += svgText(60, y + 20, j.name, { anchor: "start", size: 12, weight: 700, fill: toneVar(j.tone, "text") });
        // cpu bar
        svg += sketchRect(168, y, (j.cpu / cap.cpu) * 460, 22, { seed: `drf-cpu-${i}`, fill: toneVar(j.tone, "fill"), stroke: toneVar(j.tone, "stroke"), rx: 5 });
        svg += svgText(168 + (j.cpu / cap.cpu) * 460 + 14, y + 15, `CPU ${j.cpu}`, { anchor: "start", size: 10, mono: true, fill: "var(--ink-muted)" });
        // gpu bar
        svg += sketchRect(168, y + 28, (j.gpu / cap.gpu) * 460, 22, { seed: `drf-gpu-${i}`, fill: toneVar(j.tone, "fill"), stroke: toneVar(j.tone, "stroke"), rx: 5, dashed: true });
        svg += svgText(168 + (j.gpu / cap.gpu) * 460 + 14, y + 43, `GPU ${j.gpu} · 主占比 ${(dom * 100).toFixed(0)}%`, { anchor: "start", size: 10, mono: true, fill: "var(--ink-muted)" });
      });

      const verdict = `DRF 贪心分配：CPU 用 ${usedCpu}/${cap.cpu}，GPU 用 ${usedGpu}/${cap.gpu} —— 让各作业的『主资源占比』尽量拉平，没人撑死一种资源、饿死另一种`;
      svg += `<g><rect x="${W / 2 - 340}" y="${H - 46}" width="680" height="34" rx="9" fill="var(--green-fill)" stroke="var(--green-stroke)" stroke-width="2.2"/>`;
      svg += svgText(W / 2, H - 24, verdict, { size: 11, weight: 700, fill: "var(--green-text)" });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption("DRF（Dominant Resource Fairness）：把多资源调度当成『按各自最重的那种资源拉平份额』——训练吃 GPU、预处理吃 CPU，贪心地把每一份给当前主占比最低的作业，直到某种资源打满。这样没人能只占光一种便宜资源。", false);
      setPlaybackUI(0, 0, false);
      $("stage-title").textContent = "DRF 主资源公平：多资源调度不按单一维度排队";
      $("stage-subtitle").textContent = "CPU 条形 + GPU 虚线条形分别显示各作业用量；主占比标注每个作业最紧的那种资源";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:var(--green-stroke)">DRF · Mesos</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        "ok",
        "DRF 公平性与利用率",
        "主占比拉平",
        jobs.map((j) => ({ label: j.name, val: `CPU ${j.cpu}/GPU ${j.gpu} · 主占比 ${(Math.max(j.cpu / cap.cpu, j.gpu / cap.gpu) * 100).toFixed(0)}%`, cls: j.tone }))
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>DRF 说明</span></div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>这是一个静态演示：DRF 已按主占比贪心分配完毕，看左图三种作业的用量如何被拉平。</span></div>
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "为什么单一维度排队在多资源世界会翻车？",
        `<p>只按『CPU 核数』或只按『卡数』排队，总会有一类作业把某种资源占光、让另一类作业拿不到它最需要的资源。DRF 把公平定义换成了『每种作业拿到的最重资源的占比尽量相等』。</p>
         <ul>
           <li><strong>训练吃 GPU、预处理吃 CPU</strong>：按 DRF 分，GPU 紧俏时训练的主占比先顶格，把后续份额让给推理/预处理，CPU 很快被打满。</li>
           <li><strong>满足三个性质</strong>：防欺骗（不会虚报需求更划算）、无嫉妒（没人更想要别人的份额）、帕累托最优（有人多拿必有人受损）。</li>
           <li><strong>工业映射</strong>：Mesos 的 DRF、K8s 的多维资源请求、YARN 的 Dominant Resource Calculator，都是同一思想的不同实现。</li>
         </ul>`,
        "../22-distributed-scheduling-placement/",
        "DIST-22 分布式调度与容灾放置"
      );
    },
    next() {}, prev() {}, seek() {},
    reset() { stopPlayback(); this.render(); },
  };

  /* ========================================================================
     TAB: ZAB 主序广播 vs EPaxos 无主提交（DIST-05）——保序与快 RTT 的取舍
     ======================================================================== */

  const tabZab = {
    mode: "zab", // "zab" | "epaxos"
    conflictRate: 5, // % overlap of write-set (EPaxos pain driver)
    render() {
      const W = 780, H = 440;
      const isZab = this.mode === "zab";
      let svg = "";

      if (isZab) {
        // single leader + 3 followers, strict in-order commits via zxid
        svg += sketchRect(90, 60, 168, 70, { seed: "zab-leader", fill: "var(--amber-fill)", stroke: "var(--amber-stroke)", width: 2.2, shadow: true });
        svg += svgText(174, 88, "Leader（纪元 e=3）", { size: 12.5, hand: true, weight: 800, fill: "var(--amber-text)" });
        svg += svgText(174, 110, "zxid = (epoch<<32)|counter", { size: 9.5, mono: true, fill: "var(--ink-muted)" });
        ["F1", "F2", "F3"].forEach((f, i) => {
          const x = 90 + i * 200;
          svg += sketchCircle(x + 230, 250, 26, { seed: `zab-f-${i}`, fill: "var(--green-fill)", stroke: "var(--green-stroke)", width: 2 });
          svg += svgText(x + 230, 255, f, { size: 12, weight: 700, fill: "var(--ink)" });
          svg += sketchArrow(154 + i * 60, 132, x + 210, 226, { seed: `zab-a-${i}`, stroke: "var(--blue-stroke)", width: 2 });
        });
        // in-order zxid chain
        ["3.1 → 3.2 → 3.3", "PROPOSAL", "严格 FIFO 按序提交"].forEach((t, i) => {
          svg += svgText(390, 320 + i * 22, t, { size: 11.5, mono: true, weight: 700, fill: i === 0 ? "var(--blue-stroke)" : "var(--ink-muted)" });
        });
      } else {
        // EPaxos: any replica commits in 1 RTT when no conflict; conflict → slow path
        const peers = [["R1", 150, 90], ["R2", 620, 90], ["R3", 150, 300], ["R4", 620, 300], ["R5", 385, 195]];
        peers.forEach(([nm, x, y], i) => {
          const leader = i === 0;
          svg += sketchCircle(x, y, 26, { seed: `ep-n-${i}`, fill: leader ? "var(--purple-fill)" : "var(--paper-card)", stroke: leader ? "var(--purple-stroke)" : "var(--ink)", width: 2.2, shadow: leader });
          svg += svgText(x, y + 4, nm, { size: 12, weight: 700, fill: "var(--ink)" });
        });
        // 1 RTT fast path arc
        svg += sketchArrow(178, 90, 590, 90, { seed: "ep-fast", stroke: "var(--green-stroke)", width: 2.4 });
        svg += svgText(385, 80, "无冲突：1 WAN RTT 提交 ✓", { size: 11, weight: 700, fill: "var(--green-stroke)" });
        // dependency chain on conflict
        if (this.conflictRate >= 30) {
          svg += sketchZigzag(200, 240, 560, 150, { stroke: "var(--red-stroke)", width: 3 });
          svg += svgText(390, 236, `冲突 ${this.conflictRate}%：依赖链级联阻塞，尾延迟可 > Multi-Paxos 4×`, { size: 11, weight: 700, fill: "var(--red-stroke)" });
        } else {
          svg += svgText(390, 236, `冲突 ${this.conflictRate}%：多数走开 Fast Path 1 RTT`, { size: 11, weight: 700, fill: "var(--ink-muted)" });
        }
      }

      const verdictTone = isZab ? "blue" : this.conflictRate >= 30 ? "red" : "green";
      const verdict = isZab
        ? "ZAB 保序但绑定单主：稳态之美在 epoch/counter 铁链 + TCP FIFO 自然保序"
        : this.conflictRate >= 30
        ? `⚠ EPaxos 在 ${this.conflictRate}% 冲突下依赖图级联，尾延迟反噬，运维极难写对`
        : "EPaxos 无冲突时 1 RTT 提交很可观——试把冲突率拨高，看依赖链如何把尾延迟抬高";
      svg += `<g><rect x="${W / 2 - 340}" y="${H - 46}" width="680" height="34" rx="9" fill="${toneVar(verdictTone, "fill")}" stroke="${toneVar(verdictTone, "stroke")}" stroke-width="2.2"/>`;
      svg += svgText(W / 2, H - 24, verdict, { size: 11.5, weight: 700, fill: toneVar(verdictTone, "text") });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(
        isZab
          ? "ZAB 是为 ZooKeeper 量身的主序原子广播：64 位 zxid=(epoch<<32)|counter 把『同一纪元严格按序提交』锁成铁律；前一条没收到多数派 ACK 前，后一条绝不提交——增量状态（先建父目录 /app，再建子节点）才不会乱。边界：绑定单主、写入都要经过主。"
          : "EPaxos 让任意副本就近 1 WAN RTT 提交无冲突命令（用依赖图 + Tarjan SCC 排序）。但 2021 年 NSDI《EPaxos Revisited》实测：广域网冲突稍一抬头，依赖链级联阻塞把尾延迟推高到 Multi-Paxos 4 倍以上。同城选主备（ZAB/Raft），只有跨洲低冲突多活才值得无主的复杂度。",
        !isZab && this.conflictRate >= 30
      );
      setPlaybackUI(0, 0, false);
      $("stage-title").textContent = "ZAB 主序广播 vs EPaxos 无主提交：保序与快 RTT 的取舍";
      $("stage-subtitle").textContent = "ZAB 用 epoch+counter+TCP FIFO 铁链保主序；EPaxos 用依赖图换 1 RTT，但冲突抬头就翻车";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${toneVar(verdictTone, "stroke")}">${isZab ? "ZAB · 主序" : "EPaxos · 无主"}</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        isZab ? "ok" : this.conflictRate >= 30 ? "violated" : "ok",
        "协议取舍（强一致复制）",
        isZab ? "主备保序" : this.conflictRate >= 30 ? "尾延迟反噬" : "1 RTT",
        isZab
          ? [
              { label: "协议", val: "ZAB（主备）", cls: "blue" },
              { label: "事务标识", val: "zxid = (epoch, counter)", cls: "amber" },
              { label: "提交路径", val: "单主广播 + FIFO 保序", cls: "green" },
              { label: "代价", val: "写入绑定单主/单点", cls: "red" },
            ]
          : [
              { label: "协议", val: "EPaxos（无主）", cls: "purple" },
              { label: "无冲突提交", val: "1 WAN RTT", cls: "green" },
              { label: "冲突率", val: `${this.conflictRate}%`, cls: this.conflictRate >= 30 ? "red" : "amber" },
              { label: "高冲突代价", val: this.conflictRate >= 30 ? "尾延迟 > Multi-Paxos 4×" : "尚可控", cls: this.conflictRate >= 30 ? "red" : "green" },
            ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>协议选择</span></div>
        <div class="ctrl-group">
          <div class="seg-control">
            <button class="seg-btn ${isZab ? "active" : ""}" data-zab-m="zab" type="button">ZAB 主备</button>
            <button class="seg-btn ${!isZab ? "active danger-active" : ""}" data-zab-m="epaxos" type="button">EPaxos 无主</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>写键冲突率 = <strong>${this.conflictRate}%</strong>（EPaxos 的隐形税）</span></div>
          <input class="ctrl-slider" type="range" min="0" max="90" step="1" value="${this.conflictRate}" data-zab-conf ${isZab ? "disabled" : ""} />
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "为什么 Paxos 两侧会走出 ZAB 和 EPaxos 两条暗线？",
        `<p>主流工程教科书讲 Raft 与 Multi-Paxos，但工业界还有两条不太被讲的路：一条比 Paxos 更早把主备复制做扎实（VR→ZAB），另一条想突破跨洲单主的 2 WAN RTT 物理天花板（EPaxos 等无主协议）。</p>
         <ul>
           <li><strong>ZAB 的特点</strong>：不等价于 Paxos——它专为「依赖前置状态的增量事务」加一道主序铁链（epoch/counter + TCP FIFO + 三阶段恢复），先建父再建子才不会乱。</li>
           <li><strong>EPaxos 的幻术与回火</strong>：无冲突时漂亮（就近 1 RTT），高冲突时依赖链级联阻塞，尾延迟是 Multi-Paxos 数倍，且恢复状态机极难写对、2020 年还出过形式化缺陷披露。</li>
           <li><strong>选型分水岭</strong>：数据有地域归属（CockroachDB REGIONAL BY ROW）就用主备保局部性；只有真无归属、跨洲高频读写且键冲突率长期 <5% 才轮到 EPaxos/Accord。</li>
         </ul>`,
        "../05-vr-zab-epaxos/",
        "DIST-05 VR、ZAB 与 EPaxos"
      );

      $("controls-panel").querySelectorAll("[data-zab-m]").forEach((b) => { b.onclick = () => { this.mode = b.dataset.zabM; this.render(); }; });
      const cs = $("controls-panel").querySelector("[data-zab-conf]");
      if (cs) cs.oninput = (e) => { this.conflictRate = Number(e.target.value); this.render(); };
    },
    next() {}, prev() {}, seek() {},
    reset() { stopPlayback(); this.conflictRate = 5; this.render(); },
  };

  /* ========================================================================
     TAB: Ring vs 双二叉树 AllReduce（DIST-24）——带宽下界 vs 跳数包袱
     ======================================================================== */

  const tabAllreduce = {
    topo: "ring", // "ring" | "tree"
    N: 16,
    tensorMb: 16,

    stats() {
      const alpha = 5; // us per-hop
      const bwGbps = 400; // effective
      const N = this.N;
      const MbBytes = this.tensorMb;
      const bwMsPerChunk = (MbBytes / (bwGbps / 8)) * 1000; // ms for full tensor at line rate
      const ring = { hops: 2 * (N - 1), bw: (2 * (N - 1)) / N };
      const tree = { hops: Math.ceil(Math.log2(N)) * 2, bw: 1 };
      const t = this.topo === "ring" ? ring : tree;
      const ms = t.bw * bwMsPerChunk + (t.hops * alpha) / 1000;
      return { t, ms, ring, tree };
    },

    render() {
      const W = 780, H = 440;
      const N = Math.min(this.N, 16);
      const s = this.stats();
      const isRing = this.topo === "ring";
      let svg = "";

      const cx = 250, cy = 205, R = 148;
      const pts = [];
      for (let i = 0; i < N; i++) {
        const a = -Math.PI / 2 + (i * 2 * Math.PI) / N;
        pts.push({ x: cx + R * Math.cos(a), y: cy + R * Math.sin(a) });
      }
      if (isRing) {
        for (let i = 0; i < N; i++) {
          const a = pts[i], b = pts[(i + 1) % N];
          svg += sketchArrow(a.x, a.y, b.x, b.y, { seed: `ar-r-${i}`, stroke: "var(--blue-stroke)", width: 1.8 });
        }
        svg += svgText(cx, cy - 6, "Ring", { size: 15, hand: true, weight: 800, fill: "var(--blue-stroke)" });
        svg += svgText(cx, cy + 16, "绕环接力", { size: 10.5, mono: true, fill: "var(--ink-muted)" });
      } else {
        // double binary tree (draw as balanced tree from root)
        const root = { x: cx, y: 90 };
        const lvlY = [90, 175, 260, 340];
        const pos = [{ x: cx, y: lvlY[0] }];
        for (let i = 0; i < N - 1; i++) {
          const lvl = Math.floor(Math.log2(i + 1)) + 1;
          const idx = i + 1 - (Math.pow(2, lvl) - 1);
          const cnt = Math.pow(2, lvl);
          pos.push({ x: cx - 190 + (idx * 2 + 1) * (380 / cnt / 2), y: lvlY[Math.min(lvl, 3)] });
        }
        for (let i = 1; i < N; i++) {
          const p = Math.floor((i - 1) / 2);
          svg += sketchLine(pos[p].x, pos[p].y, pos[i].x, pos[i].y, { seed: `ar-t-${i}`, stroke: "var(--green-stroke)", width: 1.8 });
        }
        svg += svgText(cx, 56, "Double Binary Tree", { size: 13, hand: true, weight: 800, fill: "var(--green-stroke)" });
      }
      // nodes
      if (isRing) {
        pts.forEach((p, i) => {
          svg += sketchCircle(p.x, p.y, 16, { seed: `ar-n-${i}`, fill: "var(--green-fill)", stroke: "var(--green-stroke)", width: 2 });
          svg += svgText(p.x, p.y + 4, `G${i}`, { size: 9.5, mono: true, weight: 700, fill: "var(--ink)" });
        });
      }

      // stats panel
      svg += sketchRect(464, 90, 286, 250, { seed: "ar-stats", fill: "var(--paper-card)", stroke: "var(--ink)", shadow: true });
      const rows = [
        ["拓扑", isRing ? "Ring 环" : "双二叉树", isRing ? "blue" : "green"],
        ["带宽系数", isRing ? "2(N-1)/N ≈ 2（理论下界）" : "≈ 1（满载）", "blue"],
        ["跳数项", isRing ? `2(N-1)α = ${(2 * (N - 1)).toLocaleString()} 跳` : `2·log₂N = ${Math.ceil(Math.log2(N)) * 2} 跳`, isRing ? "red" : "green"],
        ["估算耗时", `≈ ${s.ms.toFixed(1)} ms`, s.ms > 20 ? "red" : "green"],
        ["张量大小", `${this.tensorMb} MB`, ""],
      ];
      rows.forEach(([k, v, tone], i) => {
        svg += svgText(482, 122 + i * 44, k, { anchor: "start", size: 10.5, mono: true, fill: "var(--ink-muted)" });
        svg += svgText(482, 141 + i * 44, v, { anchor: "start", size: 11.5, weight: 700, fill: tone ? toneVar(tone, "text") : "var(--ink)" });
      });

      const verdict = isRing
        ? `Ring 带宽触达理论下界，但 ${this.N} 卡下延迟项 2(N-1)α 开始反杀中小张量`
        : `双二叉树把跳数从 2(N-1) 砍到 2·log₂N（${this.N} 卡下 ${this.N <= 16 ? "仅 8 跳" : "对数级"}），NCCL 实测 112× 提速`;
      const vtone = isRing ? "amber" : "green";
      svg += `<g><rect x="${W / 2 - 360}" y="${H - 46}" width="720" height="34" rx="9" fill="${toneVar(vtone, "fill")}" stroke="${toneVar(vtone, "stroke")}" stroke-width="2.2"/>`;
      svg += svgText(W / 2, H - 24, verdict, { size: 11, weight: 700, fill: toneVar(vtone, "text") });
      svg += `</g>`;

      $("stage-host").innerHTML = wrapSvg(W, H, svg);
      setCaption(
        isRing
          ? `Ring AllReduce 把张量切成 N 份绕环两圈接力，通信量系数 2(N-1)/N 压到 2 以内——这是任何拓扑的理论下界，带宽利用率近 100%。但 2(N-1) 次单跳接力让延迟线性膨胀：4096 卡上 16MB 中小张量从理论 0.77ms 飙到 123.49ms。`
          : "NCCL 2.4+ 的双二叉树用两棵互补树同时吃下『树形对数延迟』与『环形满载带宽』：凑齐 hop 数从 2(N-1) 降到 2·log₂N。同一 16 MB 4096 卡，Ring 123.49ms → 双树 1.10ms，差 112 倍。中小张量选树，大张量回环。",
        false
      );
      setPlaybackUI(0, 0, false);
      $("stage-title").textContent = "Ring vs 双二叉树 AllReduce：带宽下界与跳数包袱";
      $("stage-subtitle").textContent = "切拓扑、调卡数与张量大小，看带宽系数与跳数延迟如何此消彼长";
      $("stage-header-extra").innerHTML = `<span class="stamp-badge" style="color:${isRing ? "var(--amber-stroke)" : "var(--green-stroke)"}">${isRing ? "Ring" : "Double Binary Tree"}</span>`;

      $("invariant-panel").innerHTML = renderStatusCard(
        s.ms > 20 ? "warn" : "ok",
        "AllReduce 拓扑账本",
        isRing ? "带宽下界" : "对数延迟",
        [
          { label: "拓扑", val: isRing ? "Ring" : "双二叉树", cls: isRing ? "blue" : "green" },
          { label: "卡数 N", val: String(N), cls: "blue" },
          { label: "带宽系数", val: isRing ? `${s.ring.bw.toFixed(2)}` : "≈1", cls: "green" },
          { label: "跳数延迟", val: isRing ? `${s.ring.hops} 跳` : `${s.tree.hops} 跳`, cls: isRing ? "red" : "green" },
        ]
      );

      $("controls-panel").innerHTML = `
        <div class="panel-heading"><span>拓扑沙盘</span></div>
        <div class="ctrl-group">
          <div class="seg-control">
            <button class="seg-btn ${isRing ? "active" : ""}" data-ar-t="ring" type="button">Ring 环</button>
            <button class="seg-btn ${!isRing ? "active green-active" : ""}" data-ar-t="tree" type="button">双二叉树</button>
          </div>
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>卡数 N = <strong>${this.N}</strong></span></div>
          <input class="ctrl-slider" type="range" min="4" max="16" step="1" value="${this.N}" data-ar-n />
        </div>
        <div class="ctrl-group">
          <div class="ctrl-label"><span>张量大小 = <strong>${this.tensorMb} MB</strong></span></div>
          <input class="ctrl-slider" type="range" min="4" max="256" step="4" value="${this.tensorMb}" data-ar-m />
        </div>
      `;

      $("explainer-panel").innerHTML = renderExplainer(
        "万卡训练的 AllReduce 为什么要两种拓扑换着用？",
        `<p>AI 集群每步要把 N 张卡的梯度同步成同一份全局梯度（AllReduce）。通信量是固定的，差别全在拓扑的<strong>带宽利用率</strong>与<strong>跳数延迟</strong>如何分配。</p>
         <ul>
           <li><strong>Ring</strong>：绕环两圈接力，带宽系数 2(N-1)/N 是理论下界，大张量带宽几乎吃满；但 2(N-1) 跳让中小张量被延迟项拖住。</li>
           <li><strong>双二叉树</strong>：两棵互补树把延迟砍到 2·log₂N，叶子与内部节点互相填带宽空档——NCCL 在千卡中小张量上比 Ring 快 112 倍。</li>
           <li><strong>工程实践</strong>：NCCL 按张量桶大小在 Ring 与 Tree 间自动切换；ZeRO/FSDP 再把 AllReduce 拆成前向 AllGather + 反向 ReduceScatter，把跨机通信尽量与计算重叠。</li>
         </ul>`,
        "../24-ai-cluster-distributed-algorithms/",
        "DIST-24 万卡 AI 集群的分布式算法"
      );

      $("controls-panel").querySelectorAll("[data-ar-t]").forEach((b) => { b.onclick = () => { this.topo = b.dataset.arT; this.render(); }; });
      const nS = $("controls-panel").querySelector("[data-ar-n]");
      if (nS) nS.oninput = (e) => { this.N = Number(e.target.value); this.render(); };
      const mS = $("controls-panel").querySelector("[data-ar-m]");
      if (mS) mS.oninput = (e) => { this.tensorMb = Number(e.target.value); this.render(); };
    },
    next() {}, prev() {}, seek() {},
    reset() { stopPlayback(); this.N = 16; this.tensorMb = 16; this.render(); },
  };

  const TABS = [tabStory, tabClock, tabCap, tabNwr, tabPaxos, tabGossip, tabCrdt, tabSnapshot, tab0, tab1, tab2, tab3, tab4, tab5, tab6, tab7, tabTimeline, tabTxn, tabMetastable, tabClock2, tabFlex, tabDrf, tabZab, tabAllreduce];

  function currentTab() {
    return TABS[appState.tab];
  }

  function switchTab(idx) {
    stopPlayback();
    appState.tab = Math.max(0, Math.min(idx, TABS.length - 1));
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.tab) === appState.tab);
    });
    // Support ?proto=3pc&step=2 deep link for the 2PC/3PC tab
    const q = window.__pgQuery;
    if (appState.tab === 11 && q && q.get("proto") === "3pc" && Number(q.get("step") || 0) >= 2) {
      tab3.protocol = "3pc";
      tab3.step = 2;
    }
    if (appState.tab === 0 && q && q.get("scene") === "raft") {
      tabStory.scene = "raft";
    }
    currentTab().render();
  }

  /* -- Theme & Controls Wiring --------------------------------------------- */

  function initTheme() {
    const qTheme = new URLSearchParams(window.location.search).get("theme");
    const saved = qTheme || localStorage.getItem("dist-pg-theme");
    const dark = saved === "dark";
    document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
    $("theme-icon").innerHTML = dark ? "&#9728;" : "&#9790;";
    $("theme-label").textContent = dark ? "浅色手账" : "深色手账";

    $("theme-toggle").onclick = () => {
      const isDark = document.documentElement.getAttribute("data-theme") === "dark";
      const next = isDark ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem("dist-pg-theme", next);
      $("theme-icon").innerHTML = next === "dark" ? "&#9728;" : "&#9790;";
      $("theme-label").textContent = next === "dark" ? "浅色手账" : "深色手账";
    };
  }

  function initPlayback() {
    $("btn-play").onclick = () => {
      if (appState.playing) {
        stopPlayback();
      } else {
        appState.playing = true;
        $("btn-play").textContent = "暂停";
        appState.timer = setInterval(() => currentTab().next(), appState.speedMs);
      }
    };
    $("btn-next").onclick = () => {
      stopPlayback();
      currentTab().next();
    };
    $("btn-prev").onclick = () => {
      stopPlayback();
      currentTab().prev();
    };
    $("btn-reset").onclick = () => currentTab().reset();
    $("timeline-slider").oninput = (e) => {
      stopPlayback();
      currentTab().seek(Number(e.target.value));
    };
    $("speed-select").onchange = (e) => {
      appState.speedMs = Number(e.target.value) || 1000;
      if (appState.playing) {
        clearInterval(appState.timer);
        appState.timer = setInterval(() => currentTab().next(), appState.speedMs);
      }
    };
  }

  async function loadTraces() {
    let data = null;
    try {
      const resp = await fetch("./data/traces.json");
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      data = await resp.json();
    } catch (_err) {
      appState.tracesError = true;
      const notice = $("cors-notice");
      if (notice) notice.classList.remove("hidden");
      return;
    }
    appState.traces = data;
    appState.tracesLoaded = true;
    if (appState.tab === 14 && !tab6.userRanBrowser) {
      tab6.loadPythonPreset(tab6.pyKey);
    } else if (appState.tab === 15) {
      tab7.step = Math.max(0, (data.tla?.[tab7.specKey]?.buggy?.trace?.length || 1) - 1);
      tab7.render();
    }
  }

  /* -- Shareable deep-state: snapshot & restore each tab's key fields ----- */

  const TAB_STATE_FIELDS = {
    0: ["scene", "proto", "n", "f", "demon"],
    1: ["mode", "sel"],
    2: ["pick", "partitionOn"],
    3: ["N", "W", "R"],
    4: ["scenario", "step"],
    5: ["N", "fanout"],
    6: ["kind", "aOps", "bOps", "merged"],
    7: ["step"],
    8: ["mode", "step"],
    9: ["preVote", "tick"],
    10: ["gcSec", "step"],
    11: ["protocol", "step"],
    12: ["algo", "nNodes", "vnodes"],
    13: ["ingestMb", "retainDays", "crossAzPrice", "flushMs", "writers"],
    14: ["bug", "seed", "dropRate"],
    15: ["specKey", "mode", "step"],
    16: ["sel"],
  };

  function serializeTab(idx, tab) {
    const fields = TAB_STATE_FIELDS[idx] || [];
    const p = new URLSearchParams();
    p.set("tab", String(idx));
    fields.forEach((k) => {
      let v = tab[k];
      if (v === undefined || v === null) return;
      if (k === "sel" && Array.isArray(v)) v = v.join(",");
      if (k === "pick" && Array.isArray(v)) v = v.join("");
      p.set(k, typeof v === "boolean" ? (v ? "1" : "0") : String(v));
    });
    return p.toString();
  }

  function applyDeepState() {
    const q = window.__pgQuery;
    if (!q) return;
    const idx = appState.tab;
    const tab = currentTab();
    const fields = TAB_STATE_FIELDS[idx] || [];
    let touched = false;
    fields.forEach((k) => {
      const raw = q.get(k);
      if (raw == null) return;
      const cur = tab[k];
      let v = raw;
      if (typeof cur === "number") v = Number(raw);
      else if (typeof cur === "boolean") v = raw === "1" || raw === "true";
      else if (k === "sel" && raw.includes(",")) v = raw.split(",").map(Number);
      else if (k === "pick") v = raw.split("");
      tab[k] = v;
      touched = true;
    });
    if (touched && typeof tab.render === "function") tab.render();
  }

  /* -- Scene card: serialize the live SVG + knobs into a downloadable PNG --- */

  function currentSceneCaption() {
    const cap = $("stage-caption");
    return cap && !cap.classList.contains("hidden") ? cap.textContent.trim() : "";
  }

  function serializeParams(idx, tab) {
    const fields = TAB_STATE_FIELDS[idx] || [];
    const parts = [];
    fields.forEach((k) => {
      let v = tab[k];
      if (v === undefined || v === null) return;
      if (k === "sel" && Array.isArray(v)) v = v.join(",");
      if (k === "pick" && Array.isArray(v)) v = v.join("");
      parts.push(`${k}=${typeof v === "boolean" ? (v ? "on" : "off") : v}`);
    });
    return parts.slice(0, 6).join(" · ");
  }

  function wrapTextLines(text, maxChars, maxLines) {
    const lines = [];
    let cur = String(text || "");
    while (cur.length > maxChars && lines.length < maxLines) {
      let cut = cur.slice(0, maxChars);
      const lp = Math.max(cut.lastIndexOf("，"), cut.lastIndexOf("、"), cut.lastIndexOf(" "), cut.lastIndexOf("。"), cut.lastIndexOf("；"));
      if (lp > maxChars * 0.4) cut = cut.slice(0, lp + 1);
      lines.push(cut);
      cur = cur.slice(cut.length);
    }
    if (cur) lines.push(cur + (cur.length > maxChars ? "…" : ""));
    return lines.slice(0, maxLines);
  }

  function initSceneCardButton() {
    const btn = $("scene-card-btn");
    if (!btn) return;
    btn.onclick = () => {
      const stageSvg = document.querySelector("#stage-host svg");
      if (!stageSvg) { btn.textContent = "无画面"; setTimeout(() => { btn.innerHTML = "&#128247; 存为卡片"; }, 1500); return; }

      const idx = appState.tab;
      const title = ($("stage-title")?.textContent || "手绘交互游乐场").trim();
      const params = serializeParams(idx, currentTab());
      const caption = currentSceneCaption();
      const badgeTxt = `徽章 ${badgeCount()}/${Object.keys(BADGES).length}`;
      const theme = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
      const css = getComputedStyle(document.documentElement);
      const bg = css.getPropertyValue("--paper-bg").trim() || (theme === "dark" ? "#171923" : "#FCFBF7");
      const ink = css.getPropertyValue("--ink").trim() || (theme === "dark" ? "#EAE6DC" : "#2B2D42");
      const muted = css.getPropertyValue("--ink-muted").trim() || "#9AA3BC";
      const accent = css.getPropertyValue("--amber-stroke").trim() || "#B45309";

      // clone svg & inline size
      const clone = stageSvg.cloneNode(true);
      clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
      const vb = stageSvg.getAttribute("viewBox") || "0 0 780 470";
      clone.setAttribute("viewBox", vb);
      const vbW = parseFloat(vb.split(" ")[2]) || 780;
      const vbH = parseFloat(vb.split(" ")[3]) || 470;

      const svgText = new XMLSerializer().serializeToString(clone);
      const svgB64 = "data:image/svg+xml;base64," + btoa(unescape(encodeURIComponent(svgText)));
      const img = new Image();
      img.onload = () => {
        try {
          const pad = 34;
          const capLines = wrapTextLines(caption, 46, 3);
          const capH = caption ? capLines.length * 20 + 18 : 0;
          const headerH = 92;
          const footerH = 44;
          const cardW = Math.max(vbW + pad * 2, 620);
          const cardH = headerH + vbH + 16 + capH + footerH + pad * 2;

          const canvas = document.createElement("canvas");
          const dpr = Math.min(2, window.devicePixelRatio || 1);
          canvas.width = cardW * dpr;
          canvas.height = cardH * dpr;
          canvas.style.width = cardW + "px";
          canvas.style.height = cardH + "px";
          const ctx = canvas.getContext("2d");
          ctx.scale(dpr, dpr);

          // background
          ctx.fillStyle = bg;
          ctx.fillRect(0, 0, cardW, cardH);
          // sketch border
          ctx.strokeStyle = ink;
          ctx.lineWidth = 2.4;
          ctx.setLineDash([]);
          ctx.strokeRect(10, 10, cardW - 20, cardH - 20);

          // title + subtitle
          ctx.fillStyle = accent;
          ctx.font = `800 22px "LXGW WenKai", "Kaiti SC", "STKaiti", "PingFang SC", sans-serif`;
          ctx.fillText(title, pad, pad + 28);
          ctx.fillStyle = muted;
          ctx.font = `600 12.5px ui-monospace, "SF Mono", Menlo, monospace`;
          const tabLabel = document.querySelectorAll(".tab-btn")[idx]?.querySelector(".tab-label")?.textContent?.trim() || `Tab ${idx + 1}`;
          ctx.fillText(`分布式算法演进录 · ${tabLabel} · ${theme === "dark" ? "深色手账" : "浅色手账"}`, pad, pad + 52);

          // stage svg
          const sx = pad;
          const sy = pad + headerH - 34;
          const availW = cardW - pad * 2;
          const scale = Math.min(availW / vbW, 1);
          const dW = vbW * scale;
          const dH = vbH * scale;
          ctx.drawImage(img, sx + (availW - dW) / 2, sy, dW, dH);

          // caption (plain text, no hype)
          let cy = sy + dH + 8;
          if (caption) {
            ctx.fillStyle = ink;
            ctx.font = `600 12px "PingFang SC", "Microsoft YaHei", sans-serif`;
            capLines.forEach((ln) => { cy += 20; ctx.fillText(ln, pad, cy); });
            cy += 18;
          } else {
            cy += 4;
          }

          // footer: knobs + badges + prompt
          ctx.strokeStyle = muted;
          ctx.lineWidth = 1.2;
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.moveTo(pad, cy + 6);
          ctx.lineTo(cardW - pad, cy + 6);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = muted;
          ctx.font = `600 11.5px ui-monospace, "SF Mono", Menlo, monospace`;
          ctx.fillText(params ? `参数 ${params}` : "默认参数", pad, cy + 28);
          ctx.fillStyle = accent;
          ctx.font = `800 12px "LXGW WenKai", "Kaiti SC", "PingFang SC", sans-serif`;
          ctx.fillText(badgeTxt, cardW - pad - 120, cy + 28);

          canvas.toBlob((blob) => {
            if (!blob) { btn.textContent = "生成失败"; setTimeout(() => { btn.innerHTML = "&#128247; 存为卡片"; }, 1600); return; }
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `dist-alg-${tabLabel.replace(/\s+/g, "-").replace(/[\\/:*?"<>|]/g, "")}-${idx + 1}.png`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
            btn.textContent = "已存 PNG";
            setTimeout(() => { btn.innerHTML = "&#128247; 存为卡片"; }, 1600);
          }, "image/png");
        } catch (err) {
          btn.textContent = "生成失败";
          setTimeout(() => { btn.innerHTML = "&#128247; 存为卡片"; }, 1600);
        }
      };
      img.onerror = () => { btn.textContent = "生成失败"; setTimeout(() => { btn.innerHTML = "&#128247; 存为卡片"; }, 1600); };
      img.src = svgB64;
    };
  }

  function initShareButton() {
    const btn = $("share-link-btn");
    if (!btn) return;
    btn.onclick = async () => {
      const idx = appState.tab;
      const qs = serializeTab(idx, currentTab());
      const url = `${window.location.origin}${window.location.pathname}?${qs}`;
      try {
        await navigator.clipboard.writeText(url);
        btn.textContent = "已复制！";
      } catch (_e) {
        window.prompt("复制当前现场链接：", url);
        btn.textContent = "已生成";
      }
      setTimeout(() => { btn.innerHTML = "&#128279; 分享现场"; }, 1600);
    };
  }

  function boot() {
    initTheme();
    initPlayback();
    if ($("dismiss-notice")) {
      $("dismiss-notice").onclick = () => $("cors-notice").classList.add("hidden");
    }
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.onclick = () => switchTab(Number(btn.dataset.tab));
    });

    // Support URL hash #tab=7 or ?tab=7 for direct deep-linking
    const params = new URLSearchParams(window.location.search);
    window.__pgQuery = params;
    const tabParam = params.get("tab");
    const initIdx = tabParam != null && !Number.isNaN(Number(tabParam)) ? Number(tabParam) : 0;
    switchTab(initIdx);
    applyDeepState();
    initShareButton();
    initSceneCardButton();
    updateBadgeChip();
    loadTraces();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
