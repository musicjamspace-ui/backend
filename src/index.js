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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPLOAD_DIR = path.resolve(__dirname, "../../client/public/uploads");
try {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  console.log("[uploads] dir:", UPLOAD_DIR);
} catch (e) {
  console.error("[uploads] failed to create dir:", e.message);
}

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase().replace(/[^.a-z0-9]/g, "");
    cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${ext || ".jpg"}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith("image/")) return cb(null, true);
    cb(new Error("Only image files are allowed"));
  },
});

const PORT = Number(process.env.PORT) || 3001;
/** Listen address: `0.0.0.0` = all interfaces (LAN + localhost). Use `127.0.0.1` to block remote access. */
const HOST = process.env.HOST || "0.0.0.0";
const JWT_SECRET = process.env.JWT_SECRET || "dev-insecure-change-me";
const DEFAULT_CLIENT_ORIGINS = ["http://localhost:8080", "http://127.0.0.1:8080"];
const extraOrigins =
  process.env.CLIENT_ORIGIN?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
const CLIENT_ORIGINS = [...new Set([...DEFAULT_CLIENT_ORIGINS, ...extraOrigins])];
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
  // Ensure TINYINT columns (room_id, hour_slot) arrive as JS numbers, not strings.
  typeCast(field, next) {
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
      return cb(null, false);
    },
    credentials: true,
    allowedHeaders: ["Content-Type", "Authorization"],
  }),
);
app.use(express.json({ limit: "1mb" }));

// Request logger (dev only)
app.use((req, _res, next) => {
  console.log(`[req] ${req.method} ${req.path}`);
  next();
});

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
    // Ensure uploads dir exists (failsafe)
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    console.log("[upload ok]", req.file.filename);
    res.json({ url: `/uploads/${req.file.filename}` });
  });
});

// ─── Store Products ────────────────────────────────────────────────────────────

const VALID_PAYMENT = new Set(["COD", "Prepayment"]);
const VALID_ORDER_STATUS = new Set(["New", "Contacted", "Dispatched", "Delivered"]);

function rowToProduct(row) {
  return {
    id: String(row.id),
    name: sqlUtf8(row.name),
    category: sqlUtf8(row.category),
    price: Number(row.price),
    image: sqlUtf8(row.image),
    images: row.images ? (typeof row.images === "string" ? JSON.parse(row.images) : row.images) : [],
    description: sqlUtf8(row.description ?? ""),
    highlights: row.highlights ? (typeof row.highlights === "string" ? JSON.parse(row.highlights) : row.highlights) : [],
    specs: row.specs ? (typeof row.specs === "string" ? JSON.parse(row.specs) : row.specs) : [],
    bestFor: row.best_for ? (typeof row.best_for === "string" ? JSON.parse(row.best_for) : row.best_for) : [],
  };
}

// GET /api/products — public
app.get("/api/products", async (_req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT id, name, category, price, image, images, description, highlights, specs, best_for
       FROM store_products ORDER BY created_at ASC`,
    );
    res.json(rows.map(rowToProduct));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: "Failed to load products" });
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
    const [rows] = await pool.execute(`SELECT * FROM store_products WHERE id = ?`, [id.trim()]);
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
    const [existing] = await pool.execute(`SELECT * FROM store_products WHERE id = ?`, [id]);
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
    const [rows] = await pool.execute(`SELECT * FROM store_products WHERE id = ?`, [id]);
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
      `SELECT id, customer, phone, product_name, amount, payment, status, notes, created_at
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
  const { id, customer, phone, productName, amount, payment = "COD", notes } = body;
  if (typeof id !== "string" || !id.trim()) return res.status(400).json({ error: "id required" });
  if (typeof customer !== "string" || !customer.trim()) return res.status(400).json({ error: "customer required" });
  if (typeof phone !== "string" || !phone.trim()) return res.status(400).json({ error: "phone required" });
  if (typeof productName !== "string" || !productName.trim()) return res.status(400).json({ error: "productName required" });
  const amountNum = Number(amount);
  if (!Number.isFinite(amountNum) || amountNum <= 0) return res.status(400).json({ error: "valid amount required" });
  if (!VALID_PAYMENT.has(payment)) return res.status(400).json({ error: "payment must be COD or Prepayment" });
  try {
    await pool.execute(
      `INSERT INTO store_orders (id, customer, phone, product_name, amount, payment, status, notes)
       VALUES (?, ?, ?, ?, ?, ?, 'New', ?)`,
      [id.trim(), customer.trim(), phone.trim(), productName.trim(), amountNum, payment, notes ? String(notes).trim() : null],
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
      productName: body.productName !== undefined ? String(body.productName).trim() : cur.productName,
      amount: body.amount !== undefined ? Number(body.amount) : cur.amount,
      payment: body.payment !== undefined ? String(body.payment) : cur.payment,
      status: body.status !== undefined ? String(body.status) : cur.status,
      notes: body.notes !== undefined ? (body.notes ? String(body.notes).trim() : null) : cur.notes,
    };
    if (!VALID_PAYMENT.has(next.payment)) return res.status(400).json({ error: "Invalid payment type" });
    if (!VALID_ORDER_STATUS.has(next.status)) return res.status(400).json({ error: "Invalid status" });
    await pool.execute(
      `UPDATE store_orders SET customer=?, phone=?, product_name=?, amount=?, payment=?, status=?, notes=?
       WHERE id = ?`,
      [next.customer, next.phone, next.productName, next.amount, next.payment, next.status, next.notes, id],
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
