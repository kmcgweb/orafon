import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import markdownIt from "markdown-it";

const LANGS = ["th", "en"];
const DEFAULT_LANG = "th";
const CONTENT = "content";
const LABELS = ["recommended", "popular", "bestseller", "new"];
// labels kept in the CMS but no longer shown as badges ("recommended" still picks the featured products)
const HIDDEN_LABELS = ["recommended", "popular"];
// pack names / units are entered once (Thai) in the CMS; English pages get these words instead
// pack types read in English in both languages (Can, Pail, Drum…); only the units stay Thai on Thai pages
const PACK_EN = { "กระป๋อง": "Can", "แกลลอน": "Gallon", "หลอดสี": "Tube", "แพ็ก": "Pack", "ถัง": "Pail" };
const PACK_WORDS = {
  en: { ...PACK_EN, "ชิ้น": "pcs", "pcs": "pcs" },
  th: { ...PACK_EN, "pcs": "ชิ้น", "L": "ลิตร" },
};
const packWord = (w, lang) => (w && PACK_WORDS[lang] && PACK_WORDS[lang][w]) || w;
// eco badge (leaf): GWP (AR4) below 150 and practically no ozone depletion; the CMS "eco" field can force it on/off
const isEco = (p, ref) => {
  if (p.eco === "yes") return true;
  if (p.eco === "no" || !ref) return false;
  const gwp = parseFloat(String(ref.gwp_ar4 ?? "").replace(/[^0-9.]/g, ""));
  const odp = parseFloat(String(ref.odp ?? "").replace(/[^0-9.]/g, ""));
  return gwp < 150 && !(odp >= 0.001);
};
const CLASS_ORDER = ["HFO", "HFO Blend", "HCFO", "HFC", "HFC Blend", "HCFC", "HC", "Natural"];
const md = markdownIt({ html: false, linkify: true, breaks: true });

/* ---------- content loading ----------
   Each YAML file is one entry saved by Sveltia CMS in i18n "single_file" form:
     th: { ...all fields... }
     en: { ...translated fields only... }
   localize() merges the requested language over Thai, so an empty English
   field falls back to the Thai value. */
function readYaml(file) {
  return yaml.load(fs.readFileSync(file, "utf8")) || {};
}

function loadFolder(name) {
  const dir = path.join(CONTENT, name);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /\.ya?ml$/.test(f))
    .map((f) => ({ slug: f.replace(/\.ya?ml$/, ""), raw: readYaml(path.join(dir, f)) }));
}

function isEmpty(v) {
  return v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0);
}

// Google title / description never fall back to the Thai text on English pages (those pages use their own defaults)
const NO_FALLBACK = ["seo_title", "seo_description", "h1_extra"];
function localize(raw, lang) {
  const out = { ...(raw[DEFAULT_LANG] || {}) };
  if (lang !== DEFAULT_LANG) {
    for (const k of NO_FALLBACK) delete out[k];
    for (const [k, v] of Object.entries(raw[lang] || {})) if (!isEmpty(v)) out[k] = v;
  }
  return out;
}

const byOrder = (a, b) =>
  (a.order ?? 999) - (b.order ?? 999) || String(a.name || a.number || a.title).localeCompare(String(b.name || b.number || b.title));

// base oils for compressor oils (category "oil")
const OIL_TYPES = { PAG: "Polyalkylene Glycol", POE: "Polyol Ester", PVE: "Polyvinyl Ether", MO: "Mineral Oil" };

function buildDb() {
  const folders = {
    refrigerants: loadFolder("refrigerants"),
    brands: loadFolder("brands"),
    products: loadFolder("products"),
    articles: loadFolder("articles"),
  };
  // dealers are one language (shop names and addresses as written). Files flagged "sample: true" are demo shops:
  // they show only on the local dev server (eleventy --serve), never in the deployed build.
  const dev = process.env.ELEVENTY_RUN_MODE === "serve";
  const dealers = loadFolder("dealers")
    .map(({ slug, raw }) => ({ ...raw, slug, lat: Number(raw.lat) || null, lng: Number(raw.lng) || null }))
    .filter((d) => !d.draft && (!d.sample || dev))
    .sort((a, b) => String(a.province).localeCompare(String(b.province), "th") || String(a.name).localeCompare(String(b.name), "th"));
  const file = (p) => (fs.existsSync(path.join(CONTENT, p)) ? readYaml(path.join(CONTENT, p)) : {});
  const singles = {
    site: file("settings/site.yml"),
    home: file("pages/home.yml"),
    about: file("pages/about.yml"),
    privacy: file("pages/privacy.yml"),
    terms: file("pages/terms.yml"),
  };

  const db = {};
  for (const lang of LANGS) {
    const L = (list) => list.map(({ slug, raw }) => ({ ...localize(raw, lang), slug }));
    const refrigerants = L(folders.refrigerants).sort(byOrder);
    const brands = L(folders.brands).sort(byOrder);
    const refMap = Object.fromEntries(refrigerants.map((r) => [r.slug, r]));
    const brandMap = Object.fromEntries(brands.map((b) => [b.slug, b]));

    const products = L(folders.products)
      .filter((p) => !p.draft)
      .map((p) => {
        const ref = refMap[p.refrigerant] || null;
        const brandObj = brandMap[p.brand] || null;
        const searchText = [p.name, p.tagline, ref?.number, ref?.class, brandObj?.name, ...(p.packages || []).map((k) => k.sku)]
          .filter(Boolean).join(" ").toLowerCase();
        // labels: recommended | popular | bestseller | new  (old "featured: true" counts as recommended)
        const labels = LABELS.filter((l) => (p.labels || []).includes(l) || (l === "recommended" && p.featured));
        // cover = the image shown on cards, menus and first on the product page (falls back to the first gallery image)
        const imgs = (p.images || []).filter(Boolean);
        const coverImage = p.cover || imgs[0] || "";
        const gallery = coverImage ? [coverImage, ...imgs.filter((i) => i !== coverImage)] : [];
        // tank colour drives the card background (falls back to the refrigerant colour)
        const tankColor = p.tank_color || ref?.color || "#2F3192";
        // applications: the product's own list, else the refrigerant's (keyed by icon for the menu + ?app= filter)
        const apps = (p.applications && p.applications.length ? p.applications : ref?.applications) || [];
        const appKeys = [...new Set(apps.map((a) => a.icon).filter(Boolean))].join(" ");
        // category: refrigerant (default) | oil | other — drives the mega menu and the ?cat= filter
        const category = ["refrigerant", "oil", "other"].includes(p.category) ? p.category : "refrigerant";
        // compressor oils are grouped by base oil (PAG / POE / PVE / MO): the CMS field, else read from the name
        const oilType = category === "oil" ? (OIL_TYPES[p.oil_type] ? p.oil_type : (String(p.name).match(/\b(PAG|POE|PVE|MO)\b/) || [])[1] || "") : "";
        // "type" used by the class filter + card line: refrigerant class (HFC…) or oil type
        const kind = ref?.class || oilType;
        // mega menu lists products under a brand heading, so the brand prefix is dropped there ("ORAFON R-32" -> "R-32")
        const bn = String(brandObj?.name || "").replace(/®/g, "").trim();
        const menuName = bn && String(p.name).toLowerCase().startsWith(bn.toLowerCase())
          ? String(p.name).slice(bn.length).replace(/^®?\s+/, "") || p.name
          : p.name;
        // oils in the mega menu show just the grade under their type card ("POE 68" -> "68")
        const oilGrade = oilType ? menuName.replace(new RegExp("^" + oilType + "\\s*"), "") : "";
        const packages = (p.packages || []).map((k) => ({ ...k, name: packWord(k.name, lang), unit: packWord(k.unit, lang) }));
        // chips on the mega-menu preview card: refrigerant facts, else oil type + pack sizes
        const previewChips = ref
          ? [ref.class, ref.safety, "GWP " + ref.gwp_ar4].filter(Boolean)
          : [oilType, ...packages.map((k) => `${k.kg} ${k.unit || "kg"}`)].filter(Boolean);
        const eco = isEco(p, ref);
        // badges shown on cards, the product page and in the label filter
        const tags = [...(eco ? ["eco"] : []), ...labels.filter((l) => !HIDDEN_LABELS.includes(l))];
        // pack sizes as one short line for the mega menu ("0.25 L · 1 L")
        const packText = packages.map((k) => `${k.kg} ${k.unit || "kg"}`).join(" · ");
        // oil comparison table: viscosity figures from the spec list (keys are free text, Thai or English)
        const spec = (re) => ((p.specs || []).find((s) => re.test(String(s.k))) || {}).v || "";
        const oilData = oilType ? { v40: spec(/40\s*°?\s*C/i), v100: spec(/100\s*°?\s*C/i), vi: spec(/\bVI\b/) } : null;
        // compact form for the table view: one unit at the end when all sizes share it ("0.25 · 1 ลิตร")
        const units = [...new Set(packages.map((k) => k.unit || "kg"))];
        const fmt = (n) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 });
        const packShort = units.length === 1 ? packages.map((k) => fmt(k.kg)).join(" · ") + " " + units[0] : packages.map((k) => `${fmt(k.kg)} ${k.unit || "kg"}`).join(" · ");
        // image alt text and page title carry the product's own words (helps Google Images match "ORAFON …")
        // search phrases: Thai buyers type "น้ำยาแอร์ r32" / "น้ำมันคอมแอร์ poe68" (often without hyphen or space),
        // so titles, alt text, descriptions and schema carry both spellings. A phrase typed in the CMS (seo_keyword) wins.
        const refNo = category === "refrigerant" && ref && ref.number ? ref.number : "";
        const refCompact = refNo.replace(/-/g, "");
        const oilM = category === "oil" ? String(p.name).match(/\b(PAG|POE|PVE|MO)\s*(\d+)/) : null;
        const oilGradeName = oilM ? `${oilM[1]} ${oilM[2]}` : "";
        const oilWord = oilM && oilM[1] === "PAG" ? "น้ำมันคอมแอร์รถยนต์" : "น้ำมันคอมแอร์";
        let seoKeyword = "", kwTitle = "";
        if (p.seo_keyword) { seoKeyword = kwTitle = String(p.seo_keyword).trim(); }
        else if (refNo) {
          seoKeyword = lang === "th" ? `น้ำยาแอร์ ${refNo} (${refCompact})` : `${refNo} (${refCompact}) refrigerant`;
          kwTitle = lang === "th" ? `น้ำยาแอร์ ${refCompact}` : `(${refCompact})`;
        } else if (oilM) {
          const compact = oilGradeName.replace(" ", "");
          seoKeyword = lang === "th" ? `${oilWord} ${oilGradeName} (${compact})` : `${oilGradeName} (${compact}) compressor oil`;
          kwTitle = lang === "th" ? `${oilWord} ${compact}` : `(${compact})`;
        }
        const imageAlt = seoKeyword && lang === "th"
          ? [`${seoKeyword} ${p.name}`, p.tagline].filter(Boolean).join(" – ")
          : [p.name, p.tagline].filter(Boolean).join(" – ");
        const titleName = kwTitle ? `${p.name} ${kwTitle}` : p.name;
        // a Google title typed in the CMS (seo_title) wins over the automatic one
        const seoTitle = p.seo_title ? String(p.seo_title).trim() : p.tagline ? `${titleName} | ${p.tagline}` : titleName;
        const baseDesc = p.seo_description || p.short || "";
        const seoDescription = kwTitle && lang === "th" && !baseDesc.includes(kwTitle) ? `${kwTitle} · ${baseDesc}` : baseDesc;
        return { ...p, imageAlt, seoTitle, seoKeyword, seoDescription, seoH1: lang === "th" ? kwTitle : "", packages, ref, brandObj, searchText, labels, eco, tags, packText, packShort, oilData, coverImage, gallery, tankColor, apps, appKeys, category, menuName, oilType, kind, oilGrade, previewChips };
      })
      .sort(byOrder);

    for (const r of refrigerants) {
      r.products = products.filter((p) => p.refrigerant === r.slug);
      // where a grade links to: its only product, or the product list filtered to that grade
      r.url = r.products.length === 1 ? `/products/${r.products[0].slug}/` : `/products/?ref=${r.slug}`;
      // "replaces" is free text (R-22 etc.); link it when we have a page for it
      r.replacesLinks = (r.replaces || []).map((num) => ({ number: num, slug: refNumberToSlug(num, refrigerants) }));
      r.replacedBy = refrigerants
        .filter((o) => (o.replaces || []).some((x) => norm(x) === norm(r.number)))
        .map((o) => ({ number: o.number, slug: o.slug }));
    }
    // A–Z with natural number order (R-22 before R-134a); "order" is still used for featured/home
    const az = (a, b) => String(a.name).localeCompare(String(b.name), "en", { numeric: true, sensitivity: "base" });
    const productsAZ = [...products].sort(az);
    for (const b of brands) {
      b.products = productsAZ.filter((p) => p.brand === b.slug);
      // about page: refrigerants first, then oils and other products
      b.groups = ["refrigerant", "oil", "other"].map((key) => ({ key, products: b.products.filter((p) => p.category === key) })).filter((g) => g.products.length);
    }

    const articles = L(folders.articles)
      .filter((a) => !a.draft)
      .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));

    const one = (k) => localize(singles[k], lang);
    db[lang] = {
      refrigerants, brands, products, articles, refMap, brandMap,
      productMap: Object.fromEntries(products.map((p) => [p.slug, p])),
      productsAZ,
      featured: products.filter((p) => p.labels.includes("recommended")),
      usedLabels: ["eco", ...LABELS].filter((l) => products.some((p) => p.tags.includes(l))),
      catCounts: ["refrigerant", "oil", "other"].map((key) => ({ key, n: products.filter((p) => p.category === key).length })).filter((c) => c.n),
      // mega menu: category -> brands -> products
      catGroups: ["refrigerant", "oil", "other"].map((key) => ({
        key,
        brands: brands
          .map((b) => {
            const ps = products.filter((p) => p.category === key && p.brand === b.slug);
            // oils: one sub-list per oil type
            const types = key === "oil" ? Object.keys(OIL_TYPES).map((t) => ({ type: t, full: OIL_TYPES[t], products: ps.filter((p) => p.oilType === t) })).filter((t) => t.products.length) : null;
            return { brand: b, products: ps, types };
          })
          .filter((g) => g.products.length),
      })).filter((c) => c.brands.length),
      appCounts: Object.values(products.reduce((acc, p) => {
        const seen = new Set();
        for (const a of p.apps) if (a.icon && !seen.has(a.icon)) { seen.add(a.icon); (acc[a.icon] ||= { key: a.icon, label: a.label, n: 0 }).n++; }
        return acc;
      }, {})).sort((a, b) => b.n - a.n),
      classCounts: CLASS_ORDER.map((c) => ({ class: c, n: products.filter((p) => p.ref && p.ref.class === c).length })).filter((x) => x.n),
      refsByClass: CLASS_ORDER.map((c) => ({ class: c, items: refrigerants.filter((r) => r.class === c) })).filter((g) => g.items.length),
      safetyCounts: Object.fromEntries(["A1", "A2L", "A2", "A3", "B1", "B2L"].map((s) => [s, refrigerants.filter((r) => r.safety === s && r.products.length).length])),
      retrofitPairs: refrigerants.reduce((n, r) => n + (r.replaces || []).length, 0),
      documents: products.flatMap((p) => (p.documents || []).map((d) => ({ ...d, product: p }))),
      site: one("site"), home: one("home"), about: one("about"), privacy: one("privacy"), terms: one("terms"),
      classes: [...new Set(refrigerants.filter((r) => r.products.length).map((r) => r.class))],
      // products page headers (?cat=): item count and up to three photos per category (recommended first);
      // "all" shows one photo from each category
      catShowcase: (() => {
        const pics = (ps) => [...new Set([...ps.filter((p) => p.labels.includes("recommended")), ...ps])].filter((p) => p.coverImage);
        const out = { all: { n: products.length, pics: [] } };
        for (const k of ["refrigerant", "oil", "other"]) {
          const ps = products.filter((p) => p.category === k);
          out[k] = { n: ps.length, pics: pics(ps).slice(0, 3) };
          if (out[k].pics[0]) out.all.pics.push(out[k].pics[0]);
        }
        return out;
      })(),
      dealers,
      dealerProvinces: [...new Set(dealers.map((d) => d.province).filter(Boolean))],
      oilTypes: Object.keys(OIL_TYPES).filter((t) => products.some((p) => p.oilType === t)).map((t) => ({ type: t, full: OIL_TYPES[t] })),
    };
  }
  return db;
}

const norm = (s) => String(s).toUpperCase().replace(/[^A-Z0-9]/g, "");
function refNumberToSlug(num, refrigerants) {
  const hit = refrigerants.find((r) => norm(r.number) === norm(num));
  return hit ? hit.slug : null;
}

/* pagination helper: one entry per (language × item) */
const perLang = (db, key) => LANGS.flatMap((lang) => db[lang][key].map((item) => ({ lang, item })));

export default function (eleventyConfig) {
  eleventyConfig.addWatchTarget(CONTENT);

  eleventyConfig.addGlobalData("langs", LANGS);
  eleventyConfig.addGlobalData("db", buildDb);
  eleventyConfig.addGlobalData("productPages", () => perLang(buildDb(), "products"));
  eleventyConfig.addGlobalData("refrigerantPages", () => perLang(buildDb(), "refrigerants"));
  eleventyConfig.addGlobalData("brandPages", () => perLang(buildDb(), "brands"));
  eleventyConfig.addGlobalData("articlePages", () => perLang(buildDb(), "articles"));
  eleventyConfig.addGlobalData("buildYear", () => new Date().getFullYear());
  // changes on every build, so browsers fetch fresh CSS/JS after each deploy (the server sends no cache headers)
  const assetV = Date.now().toString(36);
  eleventyConfig.addGlobalData("assetV", () => assetV);

  // "/products/" + "en" -> "/en/products/"
  eleventyConfig.addFilter("u", (p, lang) => (lang && lang !== DEFAULT_LANG ? `/${lang}${p}` : p));
  // banner links: external URLs untouched, site paths localized, else the linked product's page
  eleventyConfig.addFilter("bannerHref", (b, lang) => {
    const loc = (p) => (lang && lang !== DEFAULT_LANG ? `/${lang}${p}` : p);
    if (b.url) return /^https?:\/\//.test(b.url) ? b.url : loc(b.url);
    return b.product ? loc(`/products/${b.product}/`) : loc("/products/");
  });
  eleventyConfig.addFilter("md", (s) => (s ? md.render(String(s)) : ""));
  eleventyConfig.addFilter("mdInline", (s) => (s ? md.renderInline(String(s)) : ""));
  // "{years}" in text -> full years since the founding date (counted at build time)
  eleventyConfig.addFilter("withYears", (text, founded) => {
    if (!founded) return text;
    const f = new Date(founded), now = new Date();
    let y = now.getFullYear() - f.getFullYear();
    if (now.getMonth() < f.getMonth() || (now.getMonth() === f.getMonth() && now.getDate() < f.getDate())) y--;
    return String(text || "").replace(/{years}/g, String(y));
  });
  eleventyConfig.addFilter("shortNum", (num) => String(num || "").replace(/^R-?/i, ""));
  eleventyConfig.addFilter("kg", (n) => (n === undefined || n === null || n === "" ? "" : Number(n).toLocaleString("en-US", { maximumFractionDigits: 2 })));
  // GWP spans 1 … ~15,000, so bars use a log scale (0–100%)
  eleventyConfig.addFilter("gwpBar", (g) => {
    const n = parseFloat(String(g).replace(/[^0-9.]/g, "")) || 0;
    return Math.max(3, Math.min(100, Math.round((Math.log10(n + 1) / Math.log10(15000)) * 100)));
  });
  // % GWP reduction from old -> new (capped at 99 so tiny values never read as "100%")
  eleventyConfig.addFilter("gwpSaving", (oldG, newG) => {
    const o = parseFloat(String(oldG).replace(/[^0-9.]/g, "")), n = parseFloat(String(newG).replace(/[^0-9.]/g, ""));
    return o > 0 && n >= 0 && n < o ? Math.min(99, Math.round((1 - n / o) * 100)) : 0;
  });
  eleventyConfig.addFilter("json", (v) => JSON.stringify(v).replace(/</g, "\\u003c"));
  eleventyConfig.addFilter("dateFmt", (d, lang) => {
    if (!d) return "";
    const dt = new Date(d);
    return dt.toLocaleDateString(lang === "en" ? "en-GB" : "th-TH", { year: "numeric", month: "long", day: "numeric" });
  });
  eleventyConfig.addFilter("isoDate", (d) => (d ? new Date(d).toISOString().slice(0, 10) : ""));
  eleventyConfig.addFilter("absUrl", (p, site) => `${(site || "").replace(/\/$/, "")}${p}`);
  eleventyConfig.addFilter("phpStr", (s) => String(s ?? "").replace(/\\/g, "\\\\").replace(/'/g, "\\'"));

  eleventyConfig.addPassthroughCopy({ "src/assets": "assets" });
  eleventyConfig.addPassthroughCopy({ "src/admin": "admin" });
  eleventyConfig.addPassthroughCopy({ "src/.htaccess": ".htaccess" });

  return {
    dir: { input: "src", output: "_site", includes: "_includes", data: "_data" },
    templateFormats: ["njk"],
    htmlTemplateEngine: "njk",
  };
}
