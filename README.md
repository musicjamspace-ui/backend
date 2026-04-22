# Jamspace (server)

Express + MySQL API for the **`../client`** Next.js app.

## Setup

```bash
cd server
npm install
```

**MySQL:** use database **`jamspace`** (create it with `database.sql`). Default connection is **`root`** @ **`127.0.0.1:3306`** with **no password**, same as the app defaults.

- A **`.env`** file is included with those settings; set **`MYSQL_PASSWORD`** if your MySQL user has a password.
- Or copy **`.env.example`** → **`.env`** and edit.

Create the database (from repo root):

```bash
mysql -u root -p < server/database.sql
```

## Scripts

- **`npm run dev`** — API on [http://localhost:3001](http://localhost:3001) with `--watch` (run this in its **own** terminal; start **before** or **with** the Next app in `../client`).
- **`npm start`** — production (no watch)

## Notes

- Admin password row: `admin_password.id = 1` (plain text in DB, as designed).
- Booking ids are UUID v4; `PATCH` / `DELETE` require a valid UUID path param.
