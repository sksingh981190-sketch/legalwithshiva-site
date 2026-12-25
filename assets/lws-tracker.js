// Lightweight privacy-respecting visitor & lead event tracker for Legal With Shiva
// Uses Firebase Web SDK (modular CDN) -> writes validated anonymous events only.
import { initializeApp } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js";
import { getFirestore, collection, addDoc } from "https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js";

const FIREBASE_CONFIG = {
  apiKey: "AIzaSyCbYiH1cjvF8k-GEmTP6rk83nvRjnC_6Bg",
  appId: "1:785722034414:web:09982f36da95d3492dcbff",
  authDomain: "jaunty-analyzer-kf6vf.firebaseapp.com",
  messagingSenderId: "785722034414",
  projectId: "jaunty-analyzer-kf6vf",
  storageBucket: "jaunty-analyzer-kf6vf.firebasestorage.app"
};
const DB_ID = "legal-with-shiva-db";

// Skip tracking on /admin itself
if (!window.location.pathname.startsWith("/admin")) {
  let db = null;
  try {
    const app = initializeApp(FIREBASE_CONFIG);
    db = getFirestore(app, DB_ID);
  } catch (err) {
    console.debug("LWS tracker init skipped:", err);
  }

  function getVisitorId() {
    try {
      let id = localStorage.getItem("lws_vid");
      if (!id || id.length < 8 || id.length > 64) {
        id = "v_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
        localStorage.setItem("lws_vid", id);
      }
      return id;
    } catch {
      return "v_anon_" + Math.random().toString(36).slice(2, 10);
    }
  }

  function getIstDateKey() {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
      }).formatToParts(new Date());
      const y = parts.find((p) => p.type === "year").value;
      const m = parts.find((p) => p.type === "month").value;
      const d = parts.find((p) => p.type === "day").value;
      return `${y}-${m}-${d}`;
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  }

  function detectSource() {
    try {
      const params = new URLSearchParams(window.location.search);
      const utm = (params.get("utm_source") || "").toLowerCase();
      const ref = (document.referrer || "").toLowerCase();
      const hay = utm + " " + ref;
      if (hay.includes("google.")) return "Google";
      if (hay.includes("google") && utm) return "Google";
      if (hay.includes("instagram") || hay.includes("ig.")) return "Instagram";
      if (hay.includes("facebook") || hay.includes("fb.") || hay.includes("fbclid")) return "Facebook";
      if (hay.includes("whatsapp") || hay.includes("wa.me")) return "WhatsApp";
      if (!ref && !utm) return "Direct";
      if (ref.includes(window.location.hostname)) return "Direct";
      return "Other";
    } catch {
      return "Direct";
    }
  }

  function detectDevice() {
    return window.matchMedia("(max-width: 768px)").matches || /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)
      ? "Mobile"
      : "Desktop";
  }

  const VID = getVisitorId();
  const SOURCE = detectSource();
  const DEVICE = detectDevice();
  const PAGE = (window.location.pathname || "/").slice(0, 120);

  async function track(type, label = "") {
    if (!db) return;
    try {
      await addDoc(collection(db, "analytics_events"), {
        type,
        page: PAGE,
        label: String(label || "").trim().slice(0, 140),
        source: SOURCE,
        device: DEVICE,
        dateKey: getIstDateKey(),
        visitorId: VID,
        ts: Date.now()
      });
    } catch (err) {
      console.debug("LWS track skipped:", err);
    }
  }

  // Record page view immediately
  track("page_view", document.title.slice(0, 80));

  // Track WhatsApp clicks, Call clicks, Share Checklist clicks
  document.addEventListener("click", (e) => {
    const waLink = e.target.closest('a[href*="wa.me/919315573454"]');
    if (waLink) {
      const txt = (waLink.textContent || "").trim() || "WhatsApp Link";
      track("wa_click", txt.slice(0, 80));
      return;
    }
    const telLink = e.target.closest('a[href^="tel:"]');
    if (telLink) {
      track("call_click", (telLink.textContent || "Call").trim().slice(0, 60));
      return;
    }
    const shareBtn = e.target.closest("[data-share-docs]");
    if (shareBtn) {
      const card = shareBtn.closest(".service-card");
      const title = card?.dataset?.service || card?.querySelector("h3")?.textContent || "Checklist";
      track("share_checklist", title.slice(0, 90));
    }
  });

  // Track form submissions (inquiry / owner / dealer)
  ["booking-form", "owner-form", "dealer-form"].forEach((id) => {
    const form = document.getElementById(id);
    if (!form) return;
    form.addEventListener("submit", () => {
      const label = id === "booking-form"
        ? (document.getElementById("req-service")?.value || "Quick Inquiry")
        : (id === "owner-form" ? "Join as Owner" : "Join as Dealer");
      track("form_submit", label.slice(0, 90));
    });
  });

  // Track debounced search keywords
  let searchTimer = null;
  ["hero-search-input", "legal-search-input"].forEach((id) => {
    const inp = document.getElementById(id);
    if (!inp) return;
    inp.addEventListener("input", () => {
      clearTimeout(searchTimer);
      const q = inp.value.trim();
      if (q.length < 3) return;
      searchTimer = setTimeout(() => track("search", q.slice(0, 80)), 900);
    });
  });
}
