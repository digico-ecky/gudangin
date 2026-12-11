-- GudangIn Relational MySQL Schema (MySQL 8.0+ / MariaDB 10.6+)
-- Charset: utf8mb4_unicode_ci

CREATE TABLE IF NOT EXISTS stores (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  slug VARCHAR(64) NOT NULL,
  features JSON NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  subscription_plan VARCHAR(32) NOT NULL DEFAULT '1_month',
  subscription_expires_at BIGINT NOT NULL DEFAULT 0,
  admin_uid VARCHAR(64) NULL,
  admin_username VARCHAR(64) NULL,
  created_by_uid VARCHAR(64) NOT NULL,
  created_at BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0,
  extra_data JSON NULL,
  version BIGINT NOT NULL DEFAULT 1,
  INDEX idx_stores_created (created_at DESC),
  INDEX idx_stores_slug (slug)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  uid VARCHAR(64) NOT NULL UNIQUE,
  username VARCHAR(64) NOT NULL,
  email VARCHAR(191) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL DEFAULT '',
  display_name VARCHAR(160) NOT NULL,
  role ENUM('admin', 'staff', 'attendance') NOT NULL DEFAULT 'staff',
  store_id VARCHAR(64) NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  active_device_id VARCHAR(120) NOT NULL DEFAULT '',
  active_device_label VARCHAR(120) NOT NULL DEFAULT '',
  active_session_at BIGINT NULL,
  active_sessions JSON NULL,
  created_at BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0,
  extra_data JSON NULL,
  version BIGINT NOT NULL DEFAULT 1,
  INDEX idx_users_store (store_id),
  INDEX idx_users_username (username)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS username_lookup (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  auth_email VARCHAR(191) NOT NULL,
  store_id VARCHAR(64) NOT NULL,
  store_name VARCHAR(160) NULL,
  role ENUM('admin', 'staff', 'attendance') NOT NULL DEFAULT 'staff',
  updated_at BIGINT NOT NULL DEFAULT 0,
  extra_data JSON NULL,
  version BIGINT NOT NULL DEFAULT 1,
  INDEX idx_lookup_store (store_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS system_meta (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  extra_data JSON NOT NULL,
  updated_at BIGINT NOT NULL DEFAULT 0,
  version BIGINT NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS store_settings (
  store_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  extra_data JSON NOT NULL,
  updated_at BIGINT NOT NULL DEFAULT 0,
  version BIGINT NOT NULL DEFAULT 1,
  PRIMARY KEY (store_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS products (
  store_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  barcode_code VARCHAR(80) NOT NULL,
  name VARCHAR(200) NOT NULL,
  nama_lower VARCHAR(200) NOT NULL,
  keywords JSON NULL,
  category VARCHAR(100) NOT NULL DEFAULT '',
  base_type VARCHAR(100) NOT NULL DEFAULT '',
  custom_specs JSON NULL,
  stock INT NOT NULL DEFAULT 0,
  min_stock INT NOT NULL DEFAULT 0,
  is_low_stock TINYINT(1) NOT NULL DEFAULT 0,
  debt_stock_qty INT NOT NULL DEFAULT 0,
  cost_price DECIMAL(15,2) NULL,
  price DECIMAL(15,2) NOT NULL DEFAULT 0,
  reseller_price DECIMAL(15,2) NULL,
  created_by_uid VARCHAR(64) NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0,
  extra_data JSON NULL,
  version BIGINT NOT NULL DEFAULT 1,
  PRIMARY KEY (store_id, id),
  INDEX idx_products_barcode (store_id, barcode_code),
  INDEX idx_products_nama (store_id, nama_lower),
  INDEX idx_products_low_stock (store_id, is_low_stock),
  INDEX idx_products_debt (store_id, debt_stock_qty)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS resellers (
  store_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  name VARCHAR(160) NOT NULL,
  phone VARCHAR(40) NOT NULL DEFAULT '',
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_by_uid VARCHAR(64) NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0,
  extra_data JSON NULL,
  version BIGINT NOT NULL DEFAULT 1,
  PRIMARY KEY (store_id, id),
  INDEX idx_resellers_active (store_id, is_active),
  INDEX idx_resellers_name (store_id, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS stock_movements (
  store_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  type VARCHAR(16) NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  barcode_code VARCHAR(80) NOT NULL DEFAULT '',
  product_name VARCHAR(200) NOT NULL DEFAULT '',
  type_summary VARCHAR(200) NOT NULL DEFAULT '',
  qty INT NOT NULL DEFAULT 0,
  in_qty INT NULL,
  unit_price DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  shopee_resi VARCHAR(128) NOT NULL DEFAULT '',
  order_source VARCHAR(32) NULL,
  reseller_id VARCHAR(64) NULL,
  reseller_name VARCHAR(160) NULL,
  debt_status VARCHAR(32) NULL,
  debt_paid_qty INT NULL,
  debt_note VARCHAR(500) NULL,
  debt_updated_at BIGINT NULL,
  date_key VARCHAR(16) NOT NULL,
  operator_uid VARCHAR(64) NOT NULL DEFAULT '',
  operator_name VARCHAR(160) NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL DEFAULT 0,
  extra_data JSON NULL,
  version BIGINT NOT NULL DEFAULT 1,
  PRIMARY KEY (store_id, id),
  INDEX idx_mov_date (store_id, date_key DESC),
  INDEX idx_mov_resi (store_id, shopee_resi),
  INDEX idx_mov_product (store_id, product_id),
  INDEX idx_mov_debt (store_id, debt_status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sales_orders (
  store_id VARCHAR(64) NOT NULL,
  id VARCHAR(128) NOT NULL,
  resi_number VARCHAR(128) NOT NULL,
  items JSON NOT NULL,
  total_qty INT NOT NULL DEFAULT 0,
  total_revenue DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_cost DECIMAL(15,2) NULL,
  total_profit DECIMAL(15,2) NULL,
  order_source VARCHAR(32) NULL,
  reseller_id VARCHAR(64) NULL,
  reseller_name VARCHAR(160) NULL,
  date_key VARCHAR(16) NOT NULL,
  packed_by_uid VARCHAR(64) NOT NULL DEFAULT '',
  packed_by_name VARCHAR(160) NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL DEFAULT 0,
  extra_data JSON NULL,
  version BIGINT NOT NULL DEFAULT 1,
  PRIMARY KEY (store_id, id),
  INDEX idx_orders_date (store_id, date_key DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS daily_summaries (
  store_id VARCHAR(64) NOT NULL,
  id VARCHAR(32) NOT NULL,
  date_key VARCHAR(16) NOT NULL,
  total_orders INT NOT NULL DEFAULT 0,
  total_revenue DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_cost DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_profit DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_items_out INT NOT NULL DEFAULT 0,
  total_items_in INT NOT NULL DEFAULT 0,
  main_store JSON NULL,
  resellers JSON NULL,
  product_sales JSON NULL,
  updated_at BIGINT NOT NULL DEFAULT 0,
  extra_data JSON NULL,
  version BIGINT NOT NULL DEFAULT 1,
  PRIMARY KEY (store_id, id),
  INDEX idx_summary_date (store_id, date_key DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS employees (
  store_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  employee_code VARCHAR(64) NOT NULL,
  name VARCHAR(160) NOT NULL,
  position VARCHAR(120) NOT NULL DEFAULT '',
  department VARCHAR(120) NOT NULL DEFAULT '',
  daily_wage DECIMAL(15,2) NULL,
  overtime_rate_per_hour DECIMAL(15,2) NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_by_uid VARCHAR(64) NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0,
  extra_data JSON NULL,
  version BIGINT NOT NULL DEFAULT 1,
  PRIMARY KEY (store_id, id),
  INDEX idx_emp_code (store_id, employee_code),
  INDEX idx_emp_name (store_id, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attendance_logs (
  store_id VARCHAR(64) NOT NULL,
  id VARCHAR(128) NOT NULL,
  date_key VARCHAR(16) NOT NULL,
  employee_id VARCHAR(64) NOT NULL,
  employee_code VARCHAR(64) NOT NULL,
  employee_name VARCHAR(160) NOT NULL,
  check_in_time VARCHAR(16) NOT NULL DEFAULT '',
  check_out_time VARCHAR(16) NOT NULL DEFAULT '',
  normal_start VARCHAR(16) NOT NULL DEFAULT '',
  normal_end VARCHAR(16) NOT NULL DEFAULT '',
  overtime_minutes INT NOT NULL DEFAULT 0,
  overtime_hours DECIMAL(8,2) NOT NULL DEFAULT 0,
  overtime_rate DECIMAL(15,2) NOT NULL DEFAULT 0,
  overtime_pay DECIMAL(15,2) NOT NULL DEFAULT 0,
  daily_wage DECIMAL(15,2) NULL,
  wage_paid TINYINT(1) NULL,
  was_late TINYINT(1) NULL,
  manual_note VARCHAR(500) NULL,
  is_manual_entry TINYINT(1) NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'present',
  recorded_by_uid VARCHAR(64) NOT NULL DEFAULT '',
  created_at BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0,
  extra_data JSON NULL,
  version BIGINT NOT NULL DEFAULT 1,
  PRIMARY KEY (store_id, id),
  INDEX idx_att_date (store_id, date_key DESC),
  INDEX idx_att_emp (store_id, employee_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS quota_daily (
  id VARCHAR(16) NOT NULL PRIMARY KEY,
  date_key VARCHAR(16) NOT NULL,
  reads_count BIGINT NOT NULL DEFAULT 0,
  writes_count BIGINT NOT NULL DEFAULT 0,
  deletes_count BIGINT NOT NULL DEFAULT 0,
  updated_at BIGINT NOT NULL DEFAULT 0,
  extra_data JSON NULL,
  version BIGINT NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS storage_summary (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  total_docs_produk BIGINT NOT NULL DEFAULT 0,
  total_docs_transaksi BIGINT NOT NULL DEFAULT 0,
  total_docs_absen BIGINT NOT NULL DEFAULT 0,
  estimated_bytes BIGINT NOT NULL DEFAULT 0,
  last_calibrated_at BIGINT NULL,
  updated_at BIGINT NOT NULL DEFAULT 0,
  extra_data JSON NULL,
  version BIGINT NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS system_metrics (
  id VARCHAR(64) NOT NULL PRIMARY KEY,
  date_key VARCHAR(16) NULL,
  reads_count BIGINT NOT NULL DEFAULT 0,
  writes_count BIGINT NOT NULL DEFAULT 0,
  deletes_count BIGINT NOT NULL DEFAULT 0,
  total_docs_produk BIGINT NOT NULL DEFAULT 0,
  total_docs_transaksi BIGINT NOT NULL DEFAULT 0,
  total_docs_absen BIGINT NOT NULL DEFAULT 0,
  estimated_bytes BIGINT NOT NULL DEFAULT 0,
  last_calibrated_at BIGINT NULL,
  updated_at BIGINT NOT NULL DEFAULT 0,
  extra_data JSON NULL,
  version BIGINT NOT NULL DEFAULT 1
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
