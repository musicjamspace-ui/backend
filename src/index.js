import "dotenv/config";
import express from "express";
import cors from "cors";
import mysql from "mysql2/promise";
import jwt from "jsonwebtoken";
import { randomUUID } from "crypto";
import os from "os";
import multer from "multer";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { v2 as cloudinary } from "cloudinary";
import { SEED_STORE_PRODUCTS } from "./seedStoreProducts.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_DIR = path.resolve(__dirname, "../../client/public/uploads");
try {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  console.log("[uploads] dir:", UPLOAD_DIR);
} catch (e) {
  console.error("[uploads] failed to create dir:", e.message);
}

const CLOUDINARY_URL = process.env.CLOUDINARY_URL?.trim() || "";
const cloudinaryUrlMatch = /^cloudinary:\/\/([^:]+):([^@]+)@(.+)$/.exec(CLOUDINARY_URL);
const CLOUDINARY_CLOUD_NAME =
  process.env.CLOUDINARY_CLOUD_NAME?.trim() || cloudinaryUrlMatch?.[3]?.trim() || "";
const CLOUDINARY_API_KEY =
  process.env.CLOUDINARY_API_KEY?.trim() || cloudinaryUrlMatch?.[1]?.trim() || "";
const CLOUDINARY_API_SECRET =
  process.env.CLOUDINARY_API_SECRET?.trim() || cloudinaryUrlMatch?.[2]?.trim() || "";
const CLOUDINARY_UPLOAD_FOLDER = process.env.CLOUDINARY_UPLOAD_FOLDER?.trim() || "jamspace/products";
const CLOUDINARY_ENABLED =
  Boolean(CLOUDINARY_CLOUD_NAME) && Boolean(CLOUDINARY_API_KEY) && Boolean(CLOUDINARY_API_SECRET);

if (CLOUDINARY_ENABLED) {
  cloudinary.config({
    cloud_name: CLOUDINARY_CLOUD_NAME,
    api_key: CLOUDINARY_API_KEY,
    api_secret: CLOUDINARY_API_SECRET,
    secure: true,
  });
  console.log("[uploads] storage: cloudinary");
} else {
  console.log("[uploads] storage: local (CLOUDINARY_URL or CLOUDINARY_* env not set)");
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) return cb(null, true);
    cb(new Error("Only image files are allowed"));
  },
});

function localUploadFileName(originalname) {
  const ext = path.extname(String(originalname || "")).toLowerCase().replace(/[^.a-z0-9]/g, "");
  return `${Date.now()}-${Math.random().toString(36).slice(2)}${ext || ".jpg"}`;
}

function uploadToCloudinary(file) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: CLOUDINARY_UPLOAD_FOLDER,
        resource_type: "image",
      },
      (error, result) => {
        if (error) return reject(error);
        if (!result?.secure_url) return reject(new Error("Cloudinary returned no secure_url"));
        resolve(result.secure_url);
      },
    );
    stream.end(file.buffer);
  });
}

const PORT = Number(process.env.PORT) || 3001;
/** Listen address: `0.0.0.0` = all interfaces (LAN + localhost). Use `127.0.0.1` to block remote access. */
const HOST = process.env.HOST || "0.0.0.0";
const JWT_SECRET = process.env.JWT_SECRET || "dev-insecure-change-me";
const DEFAULT_CLIENT_ORIGINS = [
  "http://localhost:8080",
  "http://127.0.0.1:8080",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
];
const extraOrigins =
  process.env.CLIENT_ORIGIN?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
const CLIENT_ORIGINS = [...new Set([...DEFAULT_CLIENT_ORIGINS, ...extraOrigins])];

/** Any http://localhost:* or http://127.0.0.1:* (so Next on any port can call a remote API during dev). */
function isLocalDevOrigin(origin) {
  if (typeof origin !== "string" || !origin) return false;
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:") return false;
    return u.hostname === "localhost" || u.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}
const RETENTION_DAYS = 30;

/** Same calendar zone as the client (`Asia/Kathmandu`) for interpreting any stray JS Date from the driver. */
const BOOKING_DATE_TZ = "Asia/Kathmandu";

/** SELECT list: force `booking_date` as text so mysql2 never turns MySQL DATE into a JS Date (UTC JSON → wrong day). */
const BOOKING_ROW_FIELDS =
  "id, room_id, DATE_FORMAT(booking_date, '%Y-%m-%d') AS booking_date, hour_slot, band_name, contact_details, created_at";

/** Booking primary keys are UUID v4 from `randomUUID()` — reject malformed :id early. */
const BOOKING_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function isBookingId(id) {
  return typeof id === "string" && BOOKING_ID_RE.test(id);
}

function isIpv4(a) {
  return a.family === "IPv4" || a.family === 4;
}

/** Non-loopback IPv4 URLs for this machine (for logging when bound to 0.0.0.0). */
function lanApiUrls(port) {
  const out = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    if (!addrs) continue;
    for (const a of addrs) {
      if (isIpv4(a) && !a.internal) out.push(`http://${a.address}:${port}`);
    }
  }
  return out;
}

const pool = mysql.createPool({
  host: process.env.MYSQL_HOST || "127.0.0.1",
  port: Number(process.env.MYSQL_PORT) || 3306,
  user: process.env.MYSQL_USER || "root",
  password: process.env.MYSQL_PASSWORD ?? "",
  database: process.env.MYSQL_DATABASE || "jamspace",
  waitForConnections: true,
  connectionLimit: 10,
  charset: "utf8mb4",
  // Return DATE/DATETIME as "YYYY-MM-DD" strings, not JS Date objects.
  // Without this, mysql2 applies the OS/server timezone, which shifts dates
  // in Nepal (UTC+5:45) and makes calendar slots not match.
  dateStrings: true,
  // Only coerce integers for `bookings` — applying this to all tables breaks mysql2 when reading
  // `store_products` (e.g. JSON / wider integer types) and yields "Should not reach here".
  typeCast(field, next) {
    const tbl = String(field.orgTable || field.table || "");
    if (!/^bookings$/i.test(tbl)) return next();
    if (field.type === "TINY" || field.type === "SHORT" || field.type === "LONG" || field.type === "LONGLONG") {
      return Number(field.string());
    }
    return next();
  },
});

/** MySQL DATE (string or rare JS Date from driver) → "YYYY-MM-DD" for JSON without UTC day shift. */
function sqlDateToYmd(d) {
  if (d == null || d === "") return "";
  if (typeof d === "string") {
    const t = d.trim();
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(t);
    return m ? m[1] : t.slice(0, 10);
  }
  if (d instanceof Date && !Number.isNaN(d.getTime())) {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: BOOKING_DATE_TZ,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
  }
  const s = String(d).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : "";
}

function sqlUtf8(v) {
  if (v == null) return "";
  if (Buffer.isBuffer(v)) return v.toString("utf8");
  return String(v);
}

function rowToBooking(row) {
  const band = sqlUtf8(row.band_name).trim();
  const contactRaw = row.contact_details;
  const contact =
    contactRaw == null || sqlUtf8(contactRaw).trim() === "" ? null : sqlUtf8(contactRaw).trim();
  return {
    id: String(row.id),
    room: Number(row.room_id),
    date: sqlDateToYmd(row.booking_date),
    hour: Number(row.hour_slot),
    bandName: band,
    contactDetails: contact,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
  };
}

async function purgeOldBookings() {
  const [res] = await pool.execute(
    `DELETE FROM bookings WHERE created_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)`,
    [RETENTION_DAYS],
  );
  if (res.affectedRows > 0) {
    console.log(`[cleanup] removed ${res.affectedRows} booking(s) older than ${RETENTION_DAYS} days`);
  }
}

async function ensureStoreOrdersAddressColumn() {
  const dbName = process.env.MYSQL_DATABASE || "jamspace";
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS cnt
     FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ?
       AND TABLE_NAME = 'store_orders'
       AND COLUMN_NAME = 'address'`,
    [dbName],
  );
  const row = rows?.[0];
  const cnt = Number(row?.cnt ?? row?.CNT ?? Object.values(row ?? {})[0] ?? 0);
  if (cnt > 0) return;
  try {
    await pool.execute(`ALTER TABLE store_orders ADD COLUMN address VARCHAR(512) NULL AFTER phone`);
    console.log("[db] migrated store_orders: added address column");
  } catch (e) {
    // Already added (race, or schema check failed on some hosts)
    if (e.errno === 1060 || e.code === "ER_DUP_FIELDNAME") return;
    if (String(e.message || "").includes("Duplicate column name")) return;
    throw e;
  }
}

async function seedStoreProductsIfEmpty() {
  const dbName = process.env.MYSQL_DATABASE || "jamspace";
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS cnt FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'store_products'`,
    [dbName],
  );
  const trow = rows?.[0];
  const tableExists = Number(trow?.cnt ?? trow?.CNT ?? Object.values(trow ?? {})[0] ?? 0) > 0;
  if (!tableExists) {
    console.warn("[db] store_products table missing — skip seed (run database.sql)");
    return;
  }

  const [countRows] = await pool.execute(`SELECT COUNT(*) AS cnt FROM store_products`);
  const crow = countRows?.[0];
  const existing = Number(crow?.cnt ?? crow?.CNT ?? Object.values(crow ?? {})[0] ?? 0);
  if (existing > 0) return;

  let inserted = 0;
  for (const p of SEED_STORE_PRODUCTS) {
    const imgs = Array.isArray(p.images) && p.images.length ? p.images : [];
    try {
      const [res] = await pool.execute(
        `INSERT IGNORE INTO store_products (id, name, category, price, image, images, description, highlights, specs, best_for)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          p.id,
          p.name,
          p.category ?? "",
          Number(p.price),
          String(p.image || "").trim() || "/jamspace.jpg",
          JSON.stringify(imgs),
          String(p.description ?? ""),
          JSON.stringify(p.highlights ?? []),
          JSON.stringify(p.specs ?? []),
          JSON.stringify(p.bestFor ?? []),
        ],
      );
      inserted += res.affectedRows ?? 0;
    } catch (e) {
      if (e.errno === 1062 || e.code === "ER_DUP_ENTRY") continue;
      throw e;
    }
  }
  if (inserted > 0) {
    console.log(`[db] seeded store_products (${inserted} new row(s), ${SEED_STORE_PRODUCTS.length} in catalogue)`);
  }
}

function requireAuth(req, res, next) {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    jwt.verify(h.slice(7), JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
}

const app = express();
app.use(
  cors({
    origin(origin, cb) {
      if (!origin) return cb(null, true);
      if (CLIENT_ORIGINS.includes(origin)) return cb(null, true);
      if (isLocalDevOrigin(origin)) return cb(null, true);
      console.warn(`[cors] blocked Origin: ${origin} (allowed list + localhost/127.* http only)`);
      return cb(null, false);
    },
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    optionsSuccessStatus: 204,
  }),
);
app.use(express.json({ limit: "1mb" }));

// Request logger (dev only)
app.use((req, _res, next) => {
  console.log(`[req] ${req.method} ${req.path}`);
  next();
});

// Public access for uploaded store product images.
app.use("/uploads", express.static(UPLOAD_DIR));

app.get("/", (_req, res) => {
  res.type("html").send(`<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"/><title>Jamspace API</title></head>
<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:2rem;line-height:1.5">
  <h1>Jamspace API</h1>
  <p>This URL is the <strong>backend only</strong>. Open the website at
    <a href="${CLIENT_ORIGINS[0]}">${CLIENT_ORIGINS[0]}</a> (also 127.0.0.1:8080).</p>
  <p>JSON endpoints:</p>
  <ul>
    <li><a href="/api/health"><code>GET /api/health</code></a></li>
    <li><a href="/api/bookings"><code>GET /api/bookings</code></a></li>
    <li><a href="/api/products"><code>GET /api/products</code></a></li>
    <li><code>GET /api/orders</code> (admin token required)</li>
  </ul>
</body>
</html>`);
});

/**
 * Debug endpoint: raw rows from MySQL.
 * Visit http://localhost:3001/api/debug/bookings to inspect what the DB returns.
 */
app.get("/api/debug/bookings", async (_req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT ${BOOKING_ROW_FIELDS}
       FROM bookings ORDER BY booking_date ASC, hour_slot ASC LIMIT 100`,
    );
    const normalized = rows.map(rowToBooking);
    res.json({ raw: rows, normalized });
  } catch (e) {
    res.status(500).json({ error: String(e.message) });
  }
});

app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, db: true });
  } catch (e) {
    res.status(503).json({ ok: false, db: false, error: String(e.message) });
  }
});

app.post("/api/auth/login", async (req, res) => {
  const password = req.body?.password;
  if (typeof password !== "string") {
    return res.status(400).json({ error: "password required" });
  }
  try {
    const [rows] = await pool.execute(
      "SELECT password_plain FROM admin_password WHERE id = 1 LIMIT 1",
    );
    const stored = rows[0]?.password_plain;
    if (stored == null) {
      return res.status(500).json({ error: "Admin password not configured" });
    }
    if (password !== stored) {
      return res.status(401).json({ error: "Incorrect password" });
    }
    // No `expiresIn`: token stays valid until JWT_SECRET changes or client storage is cleared.
    const token = jwt.sign({ role: "admin" }, JWT_SECRET);
    return res.json({ token });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ error: "Login failed" });
  }
});

app.get("/api/bookings", async (_req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT ${BOOKING_ROW_FIELDS}
       FROM bookings ORDER BY booking_date ASC, hour_slot ASC, room_id ASC`,
    );
    res.json(rows.map(rowToBooking));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to load bookings" });
  }
});

app.post("/api/bookings", requireAuth, async (req, res) => {
  const body = req.body ?? {};
  const { room, date, hour, contactDetails } = body;
  const bandName = body.bandName ?? body.band_name;
  if (![1, 2].includes(Number(room)) || typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: "Invalid room or date" });
  }
  const h = Number(hour);
  if (!Number.isInteger(h) || h < 6 || h > 20) {
    return res.status(400).json({ error: "Invalid hour (6–20)" });
  }
  const nameStr = typeof bandName === "string" ? bandName : bandName != null ? String(bandName) : "";
  if (!nameStr.trim()) {
    return res.status(400).json({ error: "bandName required" });
  }
  const contact =
    contactDetails != null && String(contactDetails).trim()
      ? String(contactDetails).trim().slice(0, 512)
      : null;
  const id = randomUUID();
  const roomId = Number(room);
  try {
    await pool.execute(
      `INSERT INTO bookings (id, room_id, booking_date, hour_slot, band_name, contact_details)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, roomId, date, h, nameStr.trim(), contact],
    );
    const [rows] = await pool.execute(
      `SELECT ${BOOKING_ROW_FIELDS} FROM bookings WHERE id = ?`,
      [id],
    );
    res.status(201).json(rowToBooking(rows[0]));
  } catch (e) {
    if (e.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ error: "Slot already booked" });
    }
    console.error(e);
    res.status(500).json({ error: "Failed to create booking" });
  }
});

app.patch("/api/bookings/:id", requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!isBookingId(id)) {
    return res.status(400).json({ error: "Invalid booking id" });
  }
  const body = req.body ?? {};
  const { room, date, hour, contactDetails } = body;
  const bandName = body.bandName ?? body.band_name;
  try {
    const [existing] = await pool.execute(
      `SELECT ${BOOKING_ROW_FIELDS} FROM bookings WHERE id = ?`,
      [id],
    );
    if (!existing.length) {
      return res.status(404).json({ error: "Booking not found" });
    }
    const cur = existing[0];
    const nextRoom = room !== undefined ? Number(room) : Number(cur.room_id);
    const nextDate = date !== undefined ? String(date) : rowToBooking(cur).date;
    const nextHour = hour !== undefined ? Number(hour) : Number(cur.hour_slot);
    const nextBand =
      bandName !== undefined
        ? (typeof bandName === "string" ? bandName : String(bandName)).trim()
        : sqlUtf8(cur.band_name).trim();
    let nextContact = cur.contact_details;
    if (contactDetails !== undefined) {
      nextContact =
        contactDetails != null && String(contactDetails).trim()
          ? String(contactDetails).trim().slice(0, 512)
          : null;
    }
    if (![1, 2].includes(nextRoom) || !/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      return res.status(400).json({ error: "Invalid room or date" });
    }
    if (!Number.isInteger(nextHour) || nextHour < 6 || nextHour > 20) {
      return res.status(400).json({ error: "Invalid hour (6–20)" });
    }
    if (!nextBand) {
      return res.status(400).json({ error: "bandName required" });
    }
    const [conflict] = await pool.execute(
      `SELECT band_name FROM bookings WHERE room_id = ? AND booking_date = ? AND hour_slot = ? AND id <> ? LIMIT 1`,
      [nextRoom, nextDate, nextHour, id],
    );
    if (conflict.length) {
      return res.status(409).json({ error: `Slot already booked by "${conflict[0].band_name}"` });
    }
    await pool.execute(
      `UPDATE bookings SET room_id = ?, booking_date = ?, hour_slot = ?, band_name = ?, contact_details = ?
       WHERE id = ?`,
      [nextRoom, nextDate, nextHour, nextBand, nextContact, id],
    );
    const [rows] = await pool.execute(`SELECT ${BOOKING_ROW_FIELDS} FROM bookings WHERE id = ?`, [id]);
    res.json(rowToBooking(rows[0]));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to update booking" });
  }
});

app.delete("/api/bookings/:id", requireAuth, async (req, res) => {
  const { id } = req.params;
  if (!isBookingId(id)) {
    return res.status(400).json({ error: "Invalid booking id" });
  }
  try {
    const [r] = await pool.execute(`DELETE FROM bookings WHERE id = ?`, [id]);
    if (r.affectedRows === 0) {
      return res.status(404).json({ error: "Booking not found" });
    }
    res.status(204).send();
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to delete booking" });
  }
});

// ─── Image Upload ──────────────────────────────────────────────────────────────

app.post("/api/upload", requireAuth, (req, res, next) => {
  upload.single("file")(req, res, (err) => {
    if (err) {
      console.error("[upload error]", err.message);
      return res.status(400).json({ error: err.message ?? "Upload failed" });
    }
    if (!req.file) return res.status(400).json({ error: "No file received" });
    (async () => {
      try {
        if (CLOUDINARY_ENABLED) {
          const url = await uploadToCloudinary(req.file);
          console.log("[upload ok] cloudinary");
          return res.json({ url });
        }
        fs.mkdirSync(UPLOAD_DIR, { recursive: true });
        const filename = localUploadFileName(req.file.originalname);
        const localPath = path.join(UPLOAD_DIR, filename);
        fs.writeFileSync(localPath, req.file.buffer);
        console.log("[upload ok]", filename);
        return res.json({ url: `/uploads/${filename}` });
      } catch (uploadErr) {
        const msg = uploadErr instanceof Error ? uploadErr.message : "Upload failed";
        console.error("[upload error]", msg);
        return res.status(400).json({ error: msg });
      }
    })().catch(next);
  });
});

// ─── Store Products ────────────────────────────────────────────────────────────

const VALID_PAYMENT = new Set(["COD", "Prepayment"]);
const VALID_ORDER_STATUS = new Set(["New", "Contacted", "Dispatched", "Delivered"]);

const PRODUCT_SELECT_FIELDS = `id, name, category, price, image, images, description, highlights, specs, best_for`;

/** JSON column or legacy TEXT / bad data — never throw. */
function parseJsonArray(val, fallback = []) {
  if (val == null || val === "") return fallback;
  if (Array.isArray(val)) return val.map((x) => (x == null ? "" : String(x)));
  if (typeof val === "object") return fallback;
  if (typeof val === "string") {
    const t = val.trim();
    if (!t) return fallback;
    try {
      const p = JSON.parse(t);
      if (Array.isArray(p)) return p.map((x) => (x == null ? "" : String(x)));
    } catch {
      /* plain text lines or comma-separated */
      return t
        .split(/\n|,/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return fallback;
}

function parseJsonSpecs(val, fallback = []) {
  if (val == null || val === "") return fallback;
  if (Array.isArray(val)) {
    return val
      .map((x) => (x && typeof x === "object" ? x : null))
      .filter(Boolean)
      .map((o) => ({ label: String(o.label ?? ""), value: String(o.value ?? "") }));
  }
  if (typeof val === "string") {
    const t = val.trim();
    if (!t) return fallback;
    try {
      const p = JSON.parse(t);
      if (Array.isArray(p)) {
        return p
          .map((x) => (x && typeof x === "object" ? x : null))
          .filter(Boolean)
          .map((o) => ({ label: String(o.label ?? ""), value: String(o.value ?? "") }));
      }
    } catch {
      /* ignore */
    }
  }
  return fallback;
}

function parseJsonImages(val, fallback = []) {
  if (val == null || val === "") return fallback;
  if (Array.isArray(val)) return val.map((x) => String(x ?? "").trim()).filter(Boolean);
  if (typeof val === "string") {
    const t = val.trim();
    if (!t) return fallback;
    try {
      const p = JSON.parse(t);
      if (Array.isArray(p)) return p.map((x) => String(x ?? "").trim()).filter(Boolean);
    } catch {
      return [];
    }
  }
  return fallback;
}

function rowToProduct(row) {
  return {
    id: String(row.id),
    name: sqlUtf8(row.name),
    category: sqlUtf8(row.category),
    price: Number(row.price),
    image: sqlUtf8(row.image),
    images: parseJsonImages(row.images),
    description: sqlUtf8(row.description ?? ""),
    highlights: parseJsonArray(row.highlights),
    specs: parseJsonSpecs(row.specs),
    bestFor: parseJsonArray(row.best_for),
  };
}

// GET /api/products — public
app.get("/api/products", async (_req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT ${PRODUCT_SELECT_FIELDS}
       FROM store_products ORDER BY created_at ASC`,
    );
    res.json(rows.map(rowToProduct));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to load products" });
  }
});

// GET /api/products/:id — public
app.get("/api/products/:id", async (req, res) => {
  const { id } = req.params;
  if (typeof id !== "string" || !id.trim() || id.includes("..")) {
    return res.status(400).json({ error: "Invalid product id" });
  }
  try {
    const [rows] = await pool.execute(
      `SELECT ${PRODUCT_SELECT_FIELDS}
       FROM store_products WHERE id = ?`,
      [id.trim()],
    );
    if (!rows.length) return res.status(404).json({ error: "Product not found" });
    res.json(rowToProduct(rows[0]));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to load product" });
  }
});

// POST /api/products — admin only
app.post("/api/products", requireAuth, async (req, res) => {
  const body = req.body ?? {};
  const { id, name, category = "", price, image = "", images, description = "", highlights, specs, bestFor } = body;
  if (typeof id !== "string" || !id.trim()) return res.status(400).json({ error: "id required" });
  if (typeof name !== "string" || !name.trim()) return res.status(400).json({ error: "name required" });
  const priceNum = Number(price);
  if (!Number.isFinite(priceNum) || priceNum < 0) return res.status(400).json({ error: "valid price required" });
  try {
    await pool.execute(
      `INSERT INTO store_products (id, name, category, price, image, images, description, highlights, specs, best_for)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id.trim(), name.trim(), String(category).trim(), priceNum,
        String(image).trim(),
        JSON.stringify(Array.isArray(images) ? images : []),
        String(description).trim(),
        JSON.stringify(Array.isArray(highlights) ? highlights : []),
        JSON.stringify(Array.isArray(specs) ? specs : []),
        JSON.stringify(Array.isArray(bestFor) ? bestFor : []),
      ],
    );
    const [rows] = await pool.execute(
      `SELECT ${PRODUCT_SELECT_FIELDS} FROM store_products WHERE id = ?`,
      [id.trim()],
    );
    res.status(201).json(rowToProduct(rows[0]));
  } catch (e) {
    if (e.code === "ER_DUP_ENTRY") return res.status(409).json({ error: "Product ID already exists" });
    console.error(e);
    res.status(500).json({ error: "Failed to create product" });
  }
});

// PATCH /api/products/:id — admin only
app.patch("/api/products/:id", requireAuth, async (req, res) => {
  const { id } = req.params;
  const body = req.body ?? {};
  try {
    const [existing] = await pool.execute(
      `SELECT ${PRODUCT_SELECT_FIELDS} FROM store_products WHERE id = ?`,
      [id],
    );
    if (!existing.length) return res.status(404).json({ error: "Product not found" });
    const cur = rowToProduct(existing[0]);
    const next = {
      name: body.name !== undefined ? String(body.name).trim() : cur.name,
      category: body.category !== undefined ? String(body.category).trim() : cur.category,
      price: body.price !== undefined ? Number(body.price) : cur.price,
      image: body.image !== undefined ? String(body.image).trim() : cur.image,
      images: body.images !== undefined ? (Array.isArray(body.images) ? body.images : cur.images) : cur.images,
      description: body.description !== undefined ? String(body.description).trim() : cur.description,
      highlights: body.highlights !== undefined ? (Array.isArray(body.highlights) ? body.highlights : cur.highlights) : cur.highlights,
      specs: body.specs !== undefined ? (Array.isArray(body.specs) ? body.specs : cur.specs) : cur.specs,
      bestFor: body.bestFor !== undefined ? (Array.isArray(body.bestFor) ? body.bestFor : cur.bestFor) : cur.bestFor,
    };
    await pool.execute(
      `UPDATE store_products SET name=?, category=?, price=?, image=?, images=?, description=?, highlights=?, specs=?, best_for=?
       WHERE id = ?`,
      [next.name, next.category, next.price, next.image,
       JSON.stringify(next.images), next.description, JSON.stringify(next.highlights),
       JSON.stringify(next.specs), JSON.stringify(next.bestFor), id],
    );
    const [rows] = await pool.execute(
      `SELECT ${PRODUCT_SELECT_FIELDS} FROM store_products WHERE id = ?`,
      [id],
    );
    res.json(rowToProduct(rows[0]));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to update product" });
  }
});

// DELETE /api/products/:id — admin only
app.delete("/api/products/:id", requireAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const [r] = await pool.execute(`DELETE FROM store_products WHERE id = ?`, [id]);
    if (r.affectedRows === 0) return res.status(404).json({ error: "Product not found" });
    res.status(204).send();
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to delete product" });
  }
});

// ─── Store Orders ──────────────────────────────────────────────────────────────

function rowToOrder(row) {
  return {
    id: String(row.id),
    customer: sqlUtf8(row.customer),
    phone: sqlUtf8(row.phone),
    address: row.address ? sqlUtf8(row.address) : "",
    productName: sqlUtf8(row.product_name),
    amount: Number(row.amount),
    payment: String(row.payment),
    status: String(row.status),
    notes: row.notes ? sqlUtf8(row.notes) : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
  };
}

// GET /api/orders — admin only
app.get("/api/orders", requireAuth, async (_req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT id, customer, phone, address, product_name, amount, payment, status, notes, created_at
       FROM store_orders ORDER BY created_at DESC`,
    );
    res.json(rows.map(rowToOrder));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to load orders" });
  }
});

// POST /api/orders — public (Buy Now from store)
app.post("/api/orders", async (req, res) => {
  const body = req.body ?? {};
  const { id, customer, phone, address, productName, amount, payment = "COD", notes } = body;
  if (typeof id !== "string" || !id.trim()) return res.status(400).json({ error: "id required" });
  if (typeof customer !== "string" || !customer.trim()) return res.status(400).json({ error: "customer required" });
  if (typeof phone !== "string" || !phone.trim()) return res.status(400).json({ error: "phone required" });
  if (typeof productName !== "string" || !productName.trim()) return res.status(400).json({ error: "productName required" });
  const amountNum = Number(amount);
  if (!Number.isFinite(amountNum) || amountNum <= 0) return res.status(400).json({ error: "valid amount required" });
  if (!VALID_PAYMENT.has(payment)) return res.status(400).json({ error: "payment must be COD or Prepayment" });
  try {
    const addressText =
      address != null && String(address).trim()
        ? String(address).trim().slice(0, 512)
        : null;
    await pool.execute(
      `INSERT INTO store_orders (id, customer, phone, address, product_name, amount, payment, status, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'New', ?)`,
      [id.trim(), customer.trim(), phone.trim(), addressText, productName.trim(), amountNum, payment, notes ? String(notes).trim() : null],
    );
    const [rows] = await pool.execute(`SELECT * FROM store_orders WHERE id = ?`, [id.trim()]);
    res.status(201).json(rowToOrder(rows[0]));
  } catch (e) {
    if (e.code === "ER_DUP_ENTRY") return res.status(409).json({ error: "Order ID already exists" });
    console.error(e);
    res.status(500).json({ error: "Failed to create order" });
  }
});

// PATCH /api/orders/:id — admin only (update status / fields)
app.patch("/api/orders/:id", requireAuth, async (req, res) => {
  const { id } = req.params;
  const body = req.body ?? {};
  try {
    const [existing] = await pool.execute(`SELECT * FROM store_orders WHERE id = ?`, [id]);
    if (!existing.length) return res.status(404).json({ error: "Order not found" });
    const cur = rowToOrder(existing[0]);
    const next = {
      customer: body.customer !== undefined ? String(body.customer).trim() : cur.customer,
      phone: body.phone !== undefined ? String(body.phone).trim() : cur.phone,
      address:
        body.address !== undefined
          ? body.address
            ? String(body.address).trim().slice(0, 512)
            : ""
          : cur.address,
      productName: body.productName !== undefined ? String(body.productName).trim() : cur.productName,
      amount: body.amount !== undefined ? Number(body.amount) : cur.amount,
      payment: body.payment !== undefined ? String(body.payment) : cur.payment,
      status: body.status !== undefined ? String(body.status) : cur.status,
      notes: body.notes !== undefined ? (body.notes ? String(body.notes).trim() : null) : cur.notes,
    };
    if (!VALID_PAYMENT.has(next.payment)) return res.status(400).json({ error: "Invalid payment type" });
    if (!VALID_ORDER_STATUS.has(next.status)) return res.status(400).json({ error: "Invalid status" });
    await pool.execute(
      `UPDATE store_orders SET customer=?, phone=?, address=?, product_name=?, amount=?, payment=?, status=?, notes=?
       WHERE id = ?`,
      [next.customer, next.phone, next.address || null, next.productName, next.amount, next.payment, next.status, next.notes, id],
    );
    const [rows] = await pool.execute(`SELECT * FROM store_orders WHERE id = ?`, [id]);
    res.json(rowToOrder(rows[0]));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to update order" });
  }
});

// DELETE /api/orders/:id — admin only
app.delete("/api/orders/:id", requireAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const [r] = await pool.execute(`DELETE FROM store_orders WHERE id = ?`, [id]);
    if (r.affectedRows === 0) return res.status(404).json({ error: "Order not found" });
    res.status(204).send();
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to delete order" });
  }
});

app.listen(PORT, HOST, async () => {
  const dbName = process.env.MYSQL_DATABASE || "jamspace";
  const dbHost = process.env.MYSQL_HOST || "127.0.0.1";
  const dbPort = Number(process.env.MYSQL_PORT) || 3306;
  console.log(`[cors] exact allowlist: ${CLIENT_ORIGINS.join(" | ")}`);
  console.log("[cors] also allows any http://localhost:* and http://127.0.0.1:* (local dev vs remote API)");
  console.log(`Jamspace API http://localhost:${PORT}`);
  if (HOST === "0.0.0.0" || HOST === "::") {
    const lan = lanApiUrls(PORT);
    if (lan.length) {
      console.log("         (LAN) " + lan.join("  "));
    }
  } else {
    console.log(`         bind ${HOST}`);
  }
  try {
    await pool.query("SELECT 1");
    console.log(`[db] OK — ${dbName} @ ${dbHost}:${dbPort}`);
    await ensureStoreOrdersAddressColumn();
    await seedStoreProductsIfEmpty();
  } catch (e) {
    console.error("[db] MySQL connection failed:", e.message);
    console.error(`      Check server/.env (user ${process.env.MYSQL_USER || "root"}, database ${dbName}) and that MySQL is running.`);
    process.exit(1);
  }
  try {
    await purgeOldBookings();
  } catch (e) {
    console.error("[cleanup] startup failed:", e.message);
  }
  setInterval(() => {
    purgeOldBookings().catch((err) => console.error("[cleanup]", err.message));
  }, 60 * 60 * 1000);
});
