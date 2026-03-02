console.log("ROMAN: script loaded ✅", window.location.pathname);


(function () {
  
  // -----------------------------
  // 0) Wait for ROMAN_META (tiers must exist)
  // -----------------------------
  async function waitForRomanMeta(maxMs = 4000) {
    const start = Date.now();
    while (Date.now() - start < maxMs) {
      if (
        window.ROMAN_META &&
        Array.isArray(window.ROMAN_META.tiers) &&
        window.ROMAN_META.tiers.length
      ) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }

  // -----------------------------
  // 1) STATE + helpers
  // -----------------------------
  const STATE = {
    product: null,
    colorIndex: -1,
    sizeIndex: -1,
    tiers: [],
    setupFee: 0,
    groupQty: 1,

    // ✅ Admin-controlled size upcharge map (metafield)
    sizeUpchargeMap: {},

    selectedColor: null,
    selectedVariant: null,
    baseVariantPrice: 0,

    variantsBySize: {}, // size -> variant map for selected color (kept for flow)
    activeQtyInput: null, // last focused/edited input
  };

  const money = (n) => `$${Number(n || 0).toFixed(2)}`;

  function normalizeTiers(maybe) {
    if (!Array.isArray(maybe)) return [];
    return maybe
      .map((t) => ({
        min: Number(t?.min),
        price: Number(t?.price),
        sale_price: Number(t?.sale_price),
      }))
      .filter((t) => Number.isFinite(t.min) && t.min > 0)
      .sort((a, b) => a.min - b.min);
  }

  // ✅ robust JSON / object loader for size_upcharge
  function normalizeUpcharge(maybe) {
    let su = maybe;

    // liquid might output as string sometimes
    if (typeof su === "string") {
      try {
        su = JSON.parse(su);
      } catch (e) {
        su = {};
      }
    }

    // allow null/undefined
    if (!su || typeof su !== "object" || Array.isArray(su)) return {};
    return su;
  }

  function loadMetaIntoState() {
    const meta = window.ROMAN_META || {};
    STATE.tiers = normalizeTiers(meta?.tiers);

    // setup fee
    STATE.setupFee = Number(meta?.setup_fee) || 0;

    // ✅ group_quantity: default 1
    STATE.groupQty = parseInt(meta?.group_quantity) || 1;
    if (!Number.isFinite(STATE.groupQty) || STATE.groupQty < 1) STATE.groupQty = 1;

    // ✅ size_upcharge (metafield JSON map)
    STATE.sizeUpchargeMap = normalizeUpcharge(meta?.size_upcharge);

    console.log("ROMAN_META =", window.ROMAN_META);
    console.log("ROMAN: groupQty =", STATE.groupQty);
    console.log("ROMAN: sizeUpchargeMap =", STATE.sizeUpchargeMap);
  }

  function roundUpToIncrement(val, inc) {
    if (inc <= 1) return val;
    return Math.ceil(val / inc) * inc;
  }

 function normalizeImg(u) {
  if (!u) return "";
  // remove query + common size parts to match thumbnails
  const base = String(u).split("?")[0];
  return base.replace(/_(\d+x\d+|small|medium|large|grande)\./, ".").toLowerCase();
}

function setMainProductImage(src) {
  if (!src) return;

  const target = normalizeImg(src);

  // ✅ A) Ella theme: try clicking matching thumbnail (best)
  const thumbSelectors = [
    ".productView-nav img",
    ".productView-thumbnail img",
    ".productView-thumbnails img",
    ".slick-dots img",
  ];

  for (const sel of thumbSelectors) {
    const thumbs = Array.from(document.querySelectorAll(sel));
    const match = thumbs.find((img) => normalizeImg(img.src).includes(target) || target.includes(normalizeImg(img.src)));
    if (match) {
      // click the thumbnail / its parent button/link/slide
      (match.closest("button,a,.slick-slide,li,div") || match).click();
      return;
    }
  }

  // ✅ B) Fallback: update currently visible/main images
  const mainSelectors = [
    ".productView-image img",
    ".product__media img",
    ".product-single__media img",
    "[data-product-featured-media] img",
    ".product__photo img",
    ".slick-current img",
    ".swiper-slide-active img",
  ];

  mainSelectors.forEach((sel) => {
    const img = document.querySelector(sel);
    if (img) {
      img.src = src;
      img.srcset = "";
      img.loading = "eager";
    }
  });

  // ✅ C) Extra: if slick exists, refresh (helps Ella sometimes)
  if (window.jQuery) {
    const $ = window.jQuery;
    const $slider = $(".productView-image");
    if ($slider.length && $slider.hasClass("slick-initialized")) {
      try { $slider.slick("setPosition"); } catch (e) {}
    }
  }
}
  function findATCButton() {
    return (
      document.querySelector('form[action*="/cart/add"] button[type="submit"]') ||
      document.querySelector('button[name="add"]')
    );
  }

  function ensureSetsNoteNearATC() {
    const btn = findATCButton();
    if (!btn) return;

    document.getElementById("ri-sets-note")?.remove();

    // ✅ If X > 1: show "(sets of X)" next to Add to Cart
    if (STATE.groupQty > 1) {
      const note = document.createElement("span");
      note.id = "ri-sets-note";
      note.textContent = `(sets of ${STATE.groupQty})`;
      note.style.marginRight = "10px";
      note.style.fontSize = "14px";
      note.style.fontWeight = "600";
      btn.parentNode.insertBefore(note, btn);
    }
  }

  // ✅ Size key normalization (trim/case tolerant)
  function getSizeUpcharge(size) {
    const key = String(size || "").trim();
    if (!key) return 0;

    const keyUpper = key.toUpperCase();

    // exact match
    let raw = STATE.sizeUpchargeMap?.[key];
    if (raw == null) raw = STATE.sizeUpchargeMap?.[keyUpper];

    // tolerant match by normalized keys
    if (raw == null && STATE.sizeUpchargeMap && typeof STATE.sizeUpchargeMap === "object") {
      for (const k in STATE.sizeUpchargeMap) {
        if (String(k).trim().toUpperCase() === keyUpper) {
          raw = STATE.sizeUpchargeMap[k];
          break;
        }
      }
    }

    const n = Number(raw);
    return Number.isFinite(n) ? n : 0;
  }

  // -----------------------------
  // 2) Pricing + Group Increment Enforcement (total qty)

  //    ✅ upcharge comes from metafield JSON
  // -----------------------------
  function updateTotals(wrapper, applyCorrection = true) {
    const inputs = Array.from(wrapper.querySelectorAll("#ri-size-grid input"));
    let total = inputs.reduce((sum, i) => sum + Number(i.value || 0), 0);

    // ✅ Force total quantity in increments of X (only when applyCorrection = true)
    if (applyCorrection && STATE.groupQty > 1 && total > 0 && total % STATE.groupQty !== 0) {
      const corrected = roundUpToIncrement(total, STATE.groupQty);
      const needed = corrected - total;

      const target =
        STATE.activeQtyInput ||
        inputs.filter((i) => Number(i.value) > 0).pop() ||
        inputs[0];

      if (target) target.value = Number(target.value || 0) + needed;
      total = corrected;

      wrapper.querySelector("#ri-total-qty").style.color = "red";
    } else {
      wrapper.querySelector("#ri-total-qty").style.color = "inherit";
    }

    const currentTier =
      STATE.tiers.slice().filter((x) => total >= x.min).pop() || STATE.tiers[0];

    // ✅ subtotal = Σ(qty[size] * (tier.sale_price + upcharge[size]))
    let subtotal = 0;
    let focusedUnitPrice = 0;

    inputs.forEach((input) => {
      const qty = Number(input.value || 0);
      if (!qty) return;

      const size = input.dataset.size;
      const sizeExtra = getSizeUpcharge(size);

      const unitPrice = (currentTier?.sale_price || 0) + sizeExtra;
      subtotal += qty * unitPrice;

      if (STATE.activeQtyInput === input) focusedUnitPrice = unitPrice;
    });

    if (!focusedUnitPrice) focusedUnitPrice = currentTier?.sale_price || 0;

    // ✅ Grand total: add setup fee only when total > 0
    const grandTotal = total > 0 ? (subtotal + STATE.setupFee) : 0;

    // UI update
    wrapper.querySelector("#ri-total-qty").textContent = String(total);
    wrapper.querySelector("#ri-each-price").textContent = money(focusedUnitPrice);
    wrapper.querySelector("#ri-subtotal").textContent = money(subtotal);
    wrapper.querySelector("#ri-grand-total").textContent = money(grandTotal);
    updateSetsNoteByTotal(total);

    // Tier table (active size context extra)
    const activeSize = STATE.activeQtyInput?.dataset?.size || null;
    const activeExtra = activeSize ? getSizeUpcharge(activeSize) : 0;

    wrapper.querySelectorAll(".ri-reg-price-cell").forEach((td, idx) => {
      const tier = STATE.tiers[idx];
      if (!tier) return;
      td.innerHTML = `<strike>${money(tier.price + activeExtra)}</strike>`;
    });

    wrapper.querySelectorAll(".ri-sale").forEach((td, idx) => {
      const tier = STATE.tiers[idx];
      if (!tier) return;
      td.innerHTML = `<b>${money(tier.sale_price + activeExtra)}</b>`;
    });
  }
  function fillTierTableBase(wrapper) {
  if (!wrapper) return;

  // Reg (strike)
  wrapper.querySelectorAll(".ri-reg-price-cell").forEach((td, idx) => {
    const tier = STATE.tiers[idx];
    if (!tier) return;
    td.innerHTML = `<strike>${money(tier.price)}</strike>`;
  });

  // Sale (bold)
  wrapper.querySelectorAll(".ri-sale").forEach((td, idx) => {
    const tier = STATE.tiers[idx];
    if (!tier) return;
    td.innerHTML = `<b>${money(tier.sale_price)}</b>`;
  });
}
  
  // -----------------------------
  // 3) UI build (DESIGN UNCHANGED)
  // -----------------------------
  function buildUI(colorItems) {
    const btn = findATCButton();
    if (!btn) return null;

    document.getElementById("roman-tier-ui")?.remove();

    ensureSetsNoteNearATC();

    const wrapper = document.createElement("div");
    wrapper.id = "roman-tier-ui";

    wrapper.innerHTML = `
      <div class="ri-panel">
        <section class="ri-card">
          <header class="ri-head"><h3>Select a Color:</h3></header>
          <div class="ri-body">
            <div class="ri-carousel">
              <button class="ri-arrow ri-prev" type="button">‹</button>
              <div class="ri-track" role="list"></div>
              <button class="ri-arrow ri-next" type="button">›</button>
            </div>
            <div class="ri-note">Product Color: <b id="ri-color-name">Select color</b></div>
          </div>
        </section>

        <section class="ri-card">
          <header class="ri-head"><h3>Quantity & Pricing:</h3></header>
          <div class="ri-body">
            <div class="ri-table-wrap">
              <table class="ri-qty-table">
                <thead><tr><th>Quantity</th>${STATE.tiers.map(t => `<th>${t.min}+</th>`).join("")}</tr></thead>
                <tbody>
                  <tr><td>price</td>${STATE.tiers.map(() => `<td class="ri-reg-price-cell"></td>`).join("")}</tr>
                  <tr><td></td>${STATE.tiers.map(t => `<td class="ri-sale"><b>${money(t.sale_price)}</b></td>`).join("")}</tr>
                </tbody>
              </table>
            </div>

            <div class="ri-size-wrap" id="ri-size-wrap" style="display:none !important;">
              <div class="ri-size-title">Enter Quantity for Each Size:</div>
              <div class="ri-size-grid" id="ri-size-grid"></div>

              <div class="ri-summary">
                <div>Total: <b id="ri-total-qty">0</b> | Grand Total: <b id="ri-grand-total">$0.00</b></div>
                <div style="font-size:0.8em; margin-top:5px;">Price Each: <span id="ri-each-price">$0.00</span> | setup_free: <span id="ri-setup">$10.00</span> | Subtotal: <span id="ri-subtotal">$0.00</span></div>
              </div>
            </div>

          </div>
        </section>
      </div>
    `;
const form = btn.closest("form");
form.parentNode.insertBefore(wrapper, form);


setTimeout(() => {
  fillTierTableBase(wrapper);
}, 0);

return wrapper;
  }
  

  function renderSizes(wrapper, product, color) {
    const sizeWrap = wrapper.querySelector("#ri-size-wrap");
    const grid = wrapper.querySelector("#ri-size-grid");

    const variants = product.variants.filter(
      (v) => (v.options || [v.option1])[STATE.colorIndex] === color
    );

    STATE.variantsBySize = {};
    variants.forEach((v) => {
      const opts = v.options || [v.option1, v.option2, v.option3];
      const size = opts[STATE.sizeIndex];
      if (size) STATE.variantsBySize[size] = v;
    });

    const sizes = [
      ...new Set(
        variants.map((v) => (v.options || [v.option1, v.option2])[STATE.sizeIndex])
      ),
    ];

    grid.innerHTML = sizes
      .map(
        (s) => `<label class="ri-size">${s} <input type="number" min="0" value="0" data-size="${s}"></label>`
      )
      .join("");

    // ✅ Debounce correction so user can type 2 / 12 etc.
    let typingTimer = null;

    grid.querySelectorAll("input").forEach((i) => {
      i.addEventListener("focus", () => {
        STATE.activeQtyInput = i;
      });

      i.addEventListener("input", () => {
        STATE.activeQtyInput = i;
        updateTotals(wrapper, false);

        clearTimeout(typingTimer);
        typingTimer = setTimeout(() => {
          updateTotals(wrapper, true);
        }, 1800);
      });

      i.addEventListener("change", () => {
        STATE.activeQtyInput = i;
        updateTotals(wrapper, true);
      });

      i.addEventListener("blur", () => {
        STATE.activeQtyInput = i;
        updateTotals(wrapper, true);
      });
    });

    sizeWrap.style.setProperty("display", "block", "important");
    updateTotals(wrapper, true);
  }

  function mountCarousel(wrapper, colorItems, product) {
    const track = wrapper.querySelector(".ri-track");
    track.innerHTML = colorItems
      .map(
        (item) => `
        <div class="ri-item" data-color="${item.color}" style="cursor:pointer;">
          <img class="ri-thumb" src="${item.img}" alt="${item.color}">
          <div class="ri-name">${item.color}</div>
        </div>
      `
      )
      .join("");

    wrapper.querySelectorAll(".ri-item").forEach((item) => {
      item.addEventListener("click", function () {
        const color = this.dataset.color;

        wrapper.querySelectorAll(".ri-item").forEach((i) => i.classList.remove("is-active"));
        this.classList.add("is-active");
        wrapper.querySelector("#ri-color-name").textContent = color;

        STATE.selectedColor = color;

        STATE.selectedVariant = product.variants.find(
          (v) => (v.options || [v.option1])[STATE.colorIndex] === color
        );

        if (STATE.selectedVariant) {
          setMainProductImage(
            STATE.selectedVariant.featured_image?.src || STATE.selectedVariant.image
          );
          forceSelectVariantById(STATE.selectedVariant.id);
          renderSizes(wrapper, product, color);
        }
      });
    });

    wrapper.querySelector(".ri-prev").onclick = () =>
      track.scrollBy({ left: -240, behavior: "smooth" });
    wrapper.querySelector(".ri-next").onclick = () =>
      track.scrollBy({ left: 240, behavior: "smooth" });
  }

function updateSetsNoteByTotal(total) {
  const note = document.getElementById("ri-sets-note");
  if (!note) return;

  // groupQty <= 1 হলে note দরকার নেই
  if (STATE.groupQty <= 1) {
    note.remove();
    return;
  }

  // ✅ corrected total = X
  const x = total > 0 ? total : STATE.groupQty;

  // ✅ show sets of X (dynamic)
  note.textContent = `(sets of ${x})`;
}

  // -----------------------------
  // 4) Shopify product JSON helpers
  // -----------------------------
  async function getProductData() {
    const handle = window.location.pathname.match(/\/products\/([^\/]+)/)?.[1];
    const res = await fetch(`/products/${handle}.js`);
    return await res.json();
  }

  function detectOptionIndexes(product) {
    const names = (product.options || []).map((o) => (o.name || o).toLowerCase());
    let colorIndex = names.findIndex((n) => n.includes("color") || n.includes("colour"));
    let sizeIndex = names.findIndex((n) => n.includes("size"));

    if (colorIndex === -1) colorIndex = 0;
    if (sizeIndex === -1) sizeIndex = 1;

    return { colorIndex, sizeIndex };
  }

  function forceSelectVariantById(id) {
    const input = document.querySelector('input[name="id"]');
    if (input) {
      input.value = id;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  // -----------------------------
  // 5) BOOT
  // -----------------------------
async function boot() {
  const ok = await waitForRomanMeta();
  if (!ok) {
    console.log("ROMAN: ROMAN_META not ready ❌");
    return;
  }

  loadMetaIntoState();

  // ✅ ONLY meta-product should show carousel UI
  const isMeta = !!window.ROMAN_META?.is_meta_product;

  const product = await getProductData();
  if (!product) return;

  STATE.product = product;
  STATE.baseVariantPrice = product.variants?.[0]?.price || 0;

  // ✅ If NOT meta-product: show SIMPLE UI and STOP.
  if (!isMeta) {
    // Remove any previous sets note (optional)
    document.getElementById("ri-sets-note")?.remove();

    buildSimpleQuantityUI(product);
    return;
  }

  // ✅ meta-product flow ONLY
  ensureSetsNoteNearATC();

  const { colorIndex, sizeIndex } = detectOptionIndexes(product);
  STATE.colorIndex = colorIndex;
  STATE.sizeIndex = sizeIndex;

  const map = new Map();
  product.variants.forEach((v) => {
    const c = (v.options || [v.option1])[colorIndex];
    if (c && !map.has(c)) map.set(c, { color: c, img: v.featured_image?.src || v.image });
  });

  // ✅ safety: if no colors found, fallback to simple (avoid "undefined")
  const colors = Array.from(map.values());
  if (!colors.length) {
    buildSimpleQuantityUI(product);
    return;
  }

  const wrapper = buildUI(colors);
  if (wrapper) mountCarousel(wrapper, colors, product);
}

boot();









  // common porduct design
  function buildSimpleQuantityUI(product) {
  const btn = findATCButton();
  if (!btn) return null;

  document.getElementById("roman-tier-ui")?.remove();

  // ✅ show "(sets of X)" next to ATC if groupQty > 1
function ensureSetsNoteNearATC() {
  const btn = findATCButton();
  if (!btn) return;

  document.getElementById("ri-sets-note")?.remove();

  if (STATE.groupQty > 1) {
    const note = document.createElement("span");
    note.id = "ri-sets-note";
    note.textContent = `(sets of ${STATE.groupQty})`; // initial
    note.style.marginRight = "10px";
    note.style.fontSize = "14px";
    note.style.fontWeight = "600";
    note.style.display = "inline-block";

    // ✅ Add to cart এর ঠিক আগে বসাবে
    btn.parentNode.insertBefore(note, btn);
  }
}

function updateSetsNoteByQty(correctedQty) {
  const note = document.getElementById("ri-sets-note");
  if (!note) return;

  if (STATE.groupQty <= 1) {
    note.remove();
    return;
  }

  const show = correctedQty > 0 ? correctedQty : STATE.groupQty;
  note.textContent = `(sets of ${show})`;
}

  const wrapper = document.createElement("div");
  wrapper.id = "roman-tier-ui";

  // ✅ tier min + group min resolve
   const tierMin = Number(STATE.tiers?.[0]?.min || 1);
   const group = Number(STATE.groupQty || 1);
   const minQty = tierMin; // ✅ ONLY tier min

  wrapper.innerHTML = `
    <div class="ri-panel">
      <section class="ri-cardd">
        <header class="ri-head"><h3>Choose Quantity:</h3></header>
        <div class="ri-body">

          <div class="ri-table-wrap">
            <table class="ri-qty-table ri-simple-tier-table">
              <thead>
                <tr>
                  <th>Quantity</th>
                  ${STATE.tiers.map(t => `<th>${t.min}+</th>`).join("")}
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td class="ri-left-label">price</td>
                  ${STATE.tiers.map(t => `
                    <td class="ri-reg-cell">
                      <span class="ri-reg-strike">${t.price != null ? money(t.price) : ""}</span>
                    </td>
                  `).join("")}
                </tr>
                <tr>
                  <td class="ri-left-label ri-left-empty"></td>
                  ${STATE.tiers.map(t => `
                    <td class="ri-sale-cell">
                      <span class="ri-sale-red">${money(t.sale_price)}</span>
                    </td>
                  `).join("")}
                </tr>
              </tbody>
            </table>
          </div>

          <div id="ri-min-banner"
            style="
              display:none;
              margin:14px 0 10px;
              background:#e9f3ff;
              border:1px solid #cfe6ff;
              color:#d12c2c;
              font-weight:700;
              text-align:center;
              padding:12px 10px;
              border-radius:10px;
              transition: all .2s ease;
            ">
            Minimum <span id="ri-min-qty">${minQty}</span> quantity required
          </div>

          <div style="display:flex; justify-content:center; margin:10px 0 14px;">
            <div style="text-align:center;">
              <div style="opacity:.7; font-weight:600; margin-bottom:6px;">Quantity</div>
              <input
                type="number"
                id="ri-simple-qty"
                min="${minQty}"
                value="${minQty}"
                style="
                  width:120px;
                  padding:10px 12px;
                  border-radius:12px;
                  border:1px solid rgba(0,0,0,.12);
                  text-align:center;
                  font-size:16px;
                  font-weight:600;
                  outline:none;
                "
              >
            </div>
          </div>

          <div class="ri-summary" style="margin-top:6px; border-top:1px solid rgba(0,0,0,.08); padding-top:12px;">
            <div style="display:flex; justify-content:space-between; gap:10px; flex-wrap:wrap;">
              <div>Total Qty: <b id="ri-total-qty">${minQty}</b></div>
              <div>Price each: <b id="ri-each-price">${money(STATE.tiers[0]?.sale_price)}</b></div>
              <div>Subtotal: <b id="ri-subtotal">${money(minQty * (STATE.tiers[0]?.sale_price || 0))}</b></div>
            </div>

            <div style="display:flex; justify-content:space-between; gap:10px; flex-wrap:wrap; margin-top:8px;">
              <div>Setup fee: <b id="ri-setup-fee">${money(STATE.setupFee)}</b></div>
              <div>Grand Total: <b id="ri-grand-total"></b></div>
            </div>
          </div>

        </div>
      </section>
    </div>
  `;

  const form = btn.closest("form");
  form.parentNode.insertBefore(wrapper, form);
  ensureSetsNoteNearATC();       
  updateSetsNoteByQty(minQty);  

  const qtyInput = wrapper.querySelector("#ri-simple-qty");
  const banner = wrapper.querySelector("#ri-min-banner");

  // ✅ ensure shopify quantity input exists
  function setShopifyQuantityOnForm(formEl, qty) {
    if (!formEl) return;
    let q = formEl.querySelector('input[name="quantity"]');
    if (!q) {
      q = document.createElement("input");
      q.type = "hidden";
      q.name = "quantity";
      formEl.appendChild(q);
    }
    q.value = String(qty);
    q.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function setATCEnabled(enabled) {
    if (!btn) return;
    btn.disabled = !enabled;
    btn.style.opacity = enabled ? "1" : "0.6";
    btn.style.cursor = enabled ? "pointer" : "not-allowed";
  }

  function getTierForQty(qty) {
    return STATE.tiers.slice().filter(t => qty >= t.min).pop() || STATE.tiers[0];
  }

  function roundQty(qty) {
  let q = Number(qty || 0);
  if (!Number.isFinite(q)) q = 0;

  // ✅ tier min apply first (only if >0)
  if (q > 0 && q < minQty) q = minQty;

  // ✅ then bucket rounding by groupQty
  if (group > 1 && q > 0) {
    q = Math.ceil(q / group) * group;
  }

  return q;
}

  function renderTotals(qty) {
    const valid = qty >= minQty;

    banner.style.display = valid ? "none" : "block";
    setATCEnabled(valid);

    const tier = getTierForQty(qty);
    const each = Number(tier?.sale_price || 0);
    const subtotal = qty * each;
    const grand = qty > 0 ? subtotal + (Number(STATE.setupFee || 0)) : 0;

    wrapper.querySelector("#ri-total-qty").textContent = String(qty);
    wrapper.querySelector("#ri-each-price").textContent = money(each);
    wrapper.querySelector("#ri-subtotal").textContent = money(subtotal);
    wrapper.querySelector("#ri-grand-total").textContent = money(grand);

    setShopifyQuantityOnForm(form, qty);
    updateSetsNoteByQty(qty);
  }

  
  let typingTimer = null;

  qtyInput.addEventListener("input", () => {
    const raw = parseInt(qtyInput.value || 0, 10);
    const rawQty = Number.isFinite(raw) ? raw : 0;

    // live preview without forcing overwrite
    const previewTier = getTierForQty(rawQty);
    const each = Number(previewTier?.sale_price || 0);
    const subtotal = rawQty * each;
    const grand = rawQty > 0 ? subtotal + (Number(STATE.setupFee || 0)) : 0;

    wrapper.querySelector("#ri-total-qty").textContent = String(rawQty);
    wrapper.querySelector("#ri-each-price").textContent = money(each);
    wrapper.querySelector("#ri-subtotal").textContent = money(subtotal);
    wrapper.querySelector("#ri-grand-total").textContent = money(grand);

    // banner + atc state based on raw input
    const validNow = rawQty >= minQty;
    banner.style.display = validNow ? "none" : "block";
    setATCEnabled(validNow);

    // debounce auto-correct
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => {
      const corrected = roundQty(rawQty);
      qtyInput.value = String(corrected);
      renderTotals(corrected);
    }, 1800);
  });

  
  qtyInput.addEventListener("change", () => {
    const raw = parseInt(qtyInput.value || 0, 10);
    const corrected = roundQty(raw);
    qtyInput.value = String(corrected);
    renderTotals(corrected);
  });

  qtyInput.addEventListener("blur", () => {
    const raw = parseInt(qtyInput.value || 0, 10);
    const corrected = roundQty(raw);
    qtyInput.value = String(corrected);
    renderTotals(corrected);
  });

  // init
  const initial = roundQty(minQty);
  qtyInput.value = String(initial);
  renderTotals(initial);

  return wrapper;
}












  boot();
})();