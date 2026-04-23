-- Jamspace MySQL schema (lives next to the Express API in `server/`)
-- Run from repo root: mysql -u root -p < server/database.sql
-- Or: mysql -u root -p jamspace < server/database.sql
-- Or paste into MySQL Workbench / phpMyAdmin

CREATE DATABASE IF NOT EXISTS jamspace CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE jamspace;

-- Single-row admin password (plain text; change after first login in production if needed)
CREATE TABLE IF NOT EXISTS admin_password (
  id TINYINT NOT NULL PRIMARY KEY,
  password_plain VARCHAR(255) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO admin_password (id, password_plain) VALUES (1, 'jamspace2024')
ON DUPLICATE KEY UPDATE password_plain = VALUES(password_plain);

-- Bookings (history rows older than 30 days by created_at are removed by the API server job)
CREATE TABLE IF NOT EXISTS bookings (
  id CHAR(36) NOT NULL PRIMARY KEY,
  room_id TINYINT NOT NULL,
  booking_date DATE NOT NULL,
  hour_slot TINYINT NOT NULL COMMENT 'Hour 6-20 (start of 1h slot)',
  band_name VARCHAR(255) NOT NULL,
  contact_details VARCHAR(512) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_room_date_hour (room_id, booking_date, hour_slot),
  KEY idx_booking_date (booking_date),
  KEY idx_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Store products catalogue
CREATE TABLE IF NOT EXISTS store_products (
  id VARCHAR(100) NOT NULL PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  category VARCHAR(100) NOT NULL DEFAULT '',
  price INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Price in NPR',
  image VARCHAR(512) NOT NULL DEFAULT '',
  images JSON NULL COMMENT 'Array of extra image paths',
  description TEXT NULL,
  highlights JSON NULL COMMENT 'Array of highlight strings',
  specs JSON NULL COMMENT 'Array of {label, value} objects',
  best_for JSON NULL COMMENT 'Array of use-case strings',
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_category (category)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Store orders (Buy Now)
CREATE TABLE IF NOT EXISTS store_orders (
  id VARCHAR(50) NOT NULL PRIMARY KEY,
  customer VARCHAR(255) NOT NULL,
  phone VARCHAR(30) NOT NULL,
  address VARCHAR(512) NULL,
  product_name VARCHAR(255) NOT NULL,
  amount INT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Amount in NPR',
  payment ENUM('COD','Prepayment') NOT NULL DEFAULT 'COD',
  status ENUM('New','Contacted','Dispatched','Delivered') NOT NULL DEFAULT 'New',
  notes TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_status (status),
  KEY idx_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
