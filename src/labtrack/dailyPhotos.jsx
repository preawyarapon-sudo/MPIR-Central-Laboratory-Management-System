// Daily check photo evidence.
//
// The photo is taken (or picked) on the device, shrunk, and stamped with the
// date/time, instrument code and recorder name burned into the image. It is
// then sent to a Google Apps Script web app that saves it in a Google Drive
// folder (see docs/daily-check-photos-apps-script.gs) and returns the file id.
//
// Only a small reference is kept on the daily-check record (new optional
// field `photos`); the image itself lives in Drive. Removing a photo from a
// record never deletes the Drive file, so evidence is not lost.
//
// Configuration (Vercel → Settings → Environment Variables, then redeploy):
//   VITE_PHOTO_UPLOAD_URL  – the Apps Script web-app URL (…/exec)
//   VITE_PHOTO_UPLOAD_KEY  – the shared key set in the script
import { useRef, useState } from "react";
import { Camera, X, AlertTriangle } from "lucide-react";

const ENV = import.meta.env || {};
// Photo capture is switched off for now (14 ธ.ค. 2569: Daily check goes back
// to typed values only until the open issue is solved). Set to true to turn
// it back on; nothing else needs to change. Photos already saved on records
// are kept and still shown.
export const PHOTOS_ENABLED = false;
export const PHOTO_UPLOAD_URL = PHOTOS_ENABLED ? (ENV.VITE_PHOTO_UPLOAD_URL || "") : "";
const PHOTO_UPLOAD_KEY = ENV.VITE_PHOTO_UPLOAD_KEY || "";

const MAX_SIDE = 1600;       // px, long side after shrinking
const JPEG_QUALITY = 0.78;   // ~200–400 KB per photo
const MAX_PHOTOS = 4;        // per record
const OLD_PHOTO_MIN = 10;    // minutes: file older than this → flagged

const pad = (n) => String(n).padStart(2, "0");
const stampText = (d) => `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const fileSafe = (s) => String(s || "").replace(/[^\w฀-๿-]+/g, "_").slice(0, 40);

export const driveThumb = (p, w = 400) => p && p.fileId ? `https://drive.google.com/thumbnail?id=${encodeURIComponent(p.fileId)}&sz=w${w}` : "";
export const driveView = (p) => p && (p.url || (p.fileId ? `https://drive.google.com/file/d/${encodeURIComponent(p.fileId)}/view` : ""));

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("อ่านไฟล์รูปไม่ได้")); };
    img.src = url;
  });
}

// Shrink + burn the stamp into the bottom of the picture. Returns a JPEG data URL.
export async function stampPhoto(file, lines, when = new Date()) {
  const img = await loadImage(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
  const w = Math.round(img.naturalWidth * scale), h = Math.round(img.naturalHeight * scale);
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0, w, h);
  const all = [stampText(when), ...lines.filter(Boolean)];
  const fs = Math.max(14, Math.round(Math.min(w, h) * 0.034));
  const lh = Math.round(fs * 1.3), padY = Math.round(fs * 0.55), padX = Math.round(fs * 0.7);
  const boxH = all.length * lh + padY * 2;
  ctx.fillStyle = "rgba(0,0,0,0.55)";
  ctx.fillRect(0, h - boxH, w, boxH);
  ctx.fillStyle = "#FFFFFF";
  ctx.textBaseline = "top";
  all.forEach((t, i) => {
    ctx.font = `${i === 0 ? "700 " : ""}${fs}px Sarabun, "Noto Sans Thai", Tahoma, sans-serif`;
    ctx.fillText(t, padX, h - boxH + padY + i * lh, w - padX * 2);
  });
  return canvas.toDataURL("image/jpeg", JPEG_QUALITY);
}

// fetch() only throws when no readable answer came back (no signal, or the
// Apps Script stopped with an error page instead of JSON).
async function postScript(init) {
  try { return await fetch(PHOTO_UPLOAD_URL, init); }
  catch { throw new Error("เชื่อมต่อ Apps Script ไม่ได้ (สัญญาณ หรือสคริปต์ขัดข้อง)"); }
}

async function uploadPhoto(dataUrl, name, meta) {
  if (!PHOTO_UPLOAD_URL) throw new Error("ยังไม่ได้ตั้งค่าที่เก็บรูป");
  // text/plain keeps this a "simple" request (no CORS preflight), which is
  // what Apps Script web apps accept.
  const res = await postScript({
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ key: PHOTO_UPLOAD_KEY, name, mime: "image/jpeg", data: dataUrl.split(",")[1], meta }),
  });
  let out = null;
  try { out = await res.json(); } catch { /* fall through */ }
  if (!res.ok || !out || !out.ok) throw new Error((out && out.error) || `อัปโหลดไม่สำเร็จ (${res.status})`);
  return out; // { ok, id, url, savedAt }
}

// photos: array saved on the record. onChange(newArray). onBusyChange(bool)
// lets the form block "บันทึก" while an upload is still running.
export function DailyPhotos({ photos = [], onChange, equip, recorder = "", onBusyChange }) {
  const inputRef = useRef(null);
  const [pending, setPending] = useState([]); // { tmpId, preview, error }
  const configured = !!PHOTO_UPLOAD_URL;
  const list = Array.isArray(photos) ? photos : [];
  const full = list.length + pending.filter(p => !p.error).length >= MAX_PHOTOS;

  const setBusy = (next) => { if (onBusyChange) onBusyChange(next.some(p => !p.error)); };

  async function onPick(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    const now = new Date();
    const tmpId = `${now.getTime()}-${Math.random().toString(36).slice(2, 7)}`;
    const fileAgeMin = file.lastModified ? Math.round((now.getTime() - file.lastModified) / 60000) : null;
    const notFresh = fileAgeMin !== null && fileAgeMin > OLD_PHOTO_MIN;
    let preview = "";
    try {
      preview = await stampPhoto(file, [
        equip ? [equip.code, equip.name].filter(Boolean).join(" · ") : "",
        recorder ? `ผู้บันทึก: ${recorder}` : "",
        notFresh ? `ไฟล์รูปเดิม ${stampText(new Date(file.lastModified))}` : "",
      ], now);
    } catch (err) {
      alert(err.message || "อ่านไฟล์รูปไม่ได้");
      return;
    }
    let cur = [];
    setPending(p => { cur = [...p, { tmpId, preview }]; setBusy(cur); return cur; });
    const name = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}_${fileSafe(equip && equip.code)}.jpg`;
    try {
      const out = await uploadPhoto(preview, name, {
        equipmentId: equip && equip.id, equipmentCode: equip && equip.code, recorder,
        stampedAt: now.toISOString(), fileTime: file.lastModified ? new Date(file.lastModified).toISOString() : "",
      });
      const rec = {
        fileId: out.id, url: out.url || "", name,
        stampedAt: now.toISOString(), savedAt: out.savedAt || "",
        fileTime: file.lastModified ? new Date(file.lastModified).toISOString() : "",
        notFresh, by: recorder,
      };
      onChange([...(listRef.current || []), rec]);
      setPending(p => { const n = p.filter(x => x.tmpId !== tmpId); setBusy(n); return n; });
    } catch (err) {
      setPending(p => { const n = p.map(x => x.tmpId === tmpId ? { ...x, error: err.message || "อัปโหลดไม่สำเร็จ" } : x); setBusy(n); return n; });
    }
  }
  // latest saved list, so two quick uploads don't overwrite each other
  const listRef = useRef(list);
  listRef.current = list;

  const removeSaved = (i) => onChange(list.filter((_, k) => k !== i));
  const dropPending = (tmpId) => setPending(p => { const n = p.filter(x => x.tmpId !== tmpId); setBusy(n); return n; });

  const tile = { position: "relative", width: 112, height: 112, borderRadius: 10, overflow: "hidden", border: "1px solid var(--line, #D9E1EA)", background: "#F5F8F7", flex: "0 0 auto" };
  const xBtn = { position: "absolute", top: 4, right: 4, width: 24, height: 24, borderRadius: 12, border: "none", background: "rgba(0,0,0,0.55)", color: "#fff", display: "grid", placeItems: "center", cursor: "pointer", padding: 0 };

  return (
    <div data-daily-photos>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-start" }}>
        {list.map((p, i) => (
          <div key={p.fileId || i} style={tile} title={`ถ่าย ${p.stampedAt ? stampText(new Date(p.stampedAt)) : "—"}${p.savedAt ? ` · เข้าระบบ ${stampText(new Date(p.savedAt))}` : ""}`}>
            <a href={driveView(p)} target="_blank" rel="noreferrer" style={{ display: "block", width: "100%", height: "100%" }}>
              <img src={driveThumb(p, 300)} alt="รูปหลักฐาน" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
            </a>
            {p.notFresh && (
              <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, background: "rgba(176,58,46,0.9)", color: "#fff", fontSize: 10.5, padding: "2px 6px", display: "flex", gap: 3, alignItems: "center" }}>
                <AlertTriangle size={11} /> รูปเก่า
              </div>
            )}
            <button type="button" style={xBtn} aria-label="เอารูปออกจากรายการ" title="เอาออกจากรายการนี้ (ไฟล์ใน Drive ยังอยู่)" onClick={() => removeSaved(i)}><X size={14} /></button>
          </div>
        ))}
        {pending.map(p => (
          <div key={p.tmpId} style={tile}>
            <img src={p.preview} alt="" style={{ width: "100%", height: "100%", objectFit: "cover", opacity: p.error ? 0.4 : 0.6 }} />
            <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, background: p.error ? "rgba(176,58,46,0.92)" : "rgba(31,95,168,0.9)", color: "#fff", fontSize: 10.5, padding: "3px 6px", lineHeight: 1.3 }}>
              {p.error ? p.error : "กำลังอัปโหลด…"}
            </div>
            {p.error && <button type="button" style={xBtn} aria-label="ปิด" onClick={() => dropPending(p.tmpId)}><X size={14} /></button>}
          </div>
        ))}
        {configured && !full && (
          <button type="button" onClick={() => inputRef.current && inputRef.current.click()}
            style={{ ...tile, border: "1.5px dashed var(--line, #C9D3DF)", background: "#fff", cursor: "pointer", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 6, color: "var(--primary, #1F5FA8)", fontSize: 12.5, fontWeight: 600, fontFamily: "inherit" }}>
            <Camera size={22} /> ถ่ายรูป
          </button>
        )}
      </div>
      <input ref={inputRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={onPick} />
      {!configured && PHOTOS_ENABLED && (
        <div style={{ fontSize: 11.5, color: "var(--muted, #5B6675)", marginTop: 6 }}>ยังไม่ได้ตั้งค่าที่เก็บรูป (ผู้ดูแลระบบต้องใส่ลิงก์ Apps Script ใน Vercel ก่อน)</div>
      )}
    </div>
  );
}

// Small "📷 n" marker for lists.
export function PhotoCount({ photos }) {
  const n = Array.isArray(photos) ? photos.length : 0;
  if (!n) return null;
  return <span title={`มีรูปหลักฐาน ${n} รูป`} style={{ display: "inline-flex", alignItems: "center", gap: 3, fontSize: 11.5, color: "var(--muted, #5B6675)" }}><Camera size={12} /> {n}</span>;
}
