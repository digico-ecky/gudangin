# Product Requirements Document (PRD) — GudangIn v1.0

**Tagline:** *"Urusan Stok & Packing Tinggal GudangIn aja"*  
**Platform:** Web Application (React + TypeScript + Vite + Tailwind CSS + Firebase Auth & Cloud Firestore)  
**Model Bisnis:** SaaS Multi-Tenant B2B untuk UMKM & Toko Online (Shopee / Marketplace / Reseller)

---

## 1. Ringkasan Produk & Tujuan Utama

**GudangIn** adalah aplikasi manajemen operasional gudang, stok barang, packing resi pengiriman, hutang stok supplier, mitra reseller/dropshipper, serta absensi karyawan berbasis QR Scanner dalam satu workspace multi-tenant yang terisolasi per toko.

Aplikasi ini dirancang secara khusus untuk beroperasi efisien di atas batas gratis **Firebase Spark Plan** (*Zero Composite Index Dependency*, *persistentLocalCache* multi-tab, cache sesi `onSnapshot` untuk data master, rekap harian `dailySummaries`, paginasi bertahap `startAfter`, agregasi `getCountFromServer`, counter 5-shard terdistribusi, serta standarisasi zona waktu `Asia/Jakarta`) tanpa mengorbankan keamanan data maupun ketahanan operasional harian toko.

### Tujuan Utama
1. **Mempercepat Operasional Gudang:** Pemindaian barcode 1D (Code128) dan resi pengiriman secara real-time dengan validasi anti-resi-duplikat.
2. **Kontrol Finansial & Mitra untuk Pemilik Toko:** Pencatatan harga umum vs harga reseller, tagihan paket per reseller, serta pencatatan hutang stok barang masuk (status lunas/hutang/cicil bertahap) yang tersembunyi dari staff gudang.
3. **Kedisiplinan SDM Terukur:** Absensi karyawan menggunakan Kartu ID QR dengan validasi waktu server Firestore (anti-manipulasi jam perangkat) dan kalkulasi lembur otomatis.
4. **Kemandirian SaaS & Keamanan Data:** Isolasi penuh antar tenant toko, kontrol masa aktif/masa tenggang langganan dari panel Superadmin, serta sistem backup/restore JSON dan arsip Excel `.xlsx`.

---

## 2. Arsitektur Multi-Tenant & Paket Modul

Setiap toko pelanggan disimpan pada dokumen `/stores/{storeId}` dengan konfigurasi modul dan masa aktif mandiri:

| Komponen | Deskripsi |
| :--- | :--- |
| **Paket Modul (`features`)** | Toggle independen `{ stok: boolean, absensi: boolean }`. Toko dapat berlangganan modul Stok saja, Absensi saja, atau keduanya. |
| **Paket Langganan** | Pilihan paket `1_month`, `1_year`, atau `custom` dengan `subscriptionExpiresAt` (Timestamp). |
| **Masa Tenggang (*Grace Period*)** | Jika `isActive == false` atau `subscriptionExpiresAt <= request.time`, seluruh user toko (`admin`, `staff`, `attendance`) otomatis terkunci di layar *"Akses Toko Ditangguhkan — Akun Anda berada di masa tenggang, harap hubungi admin"* dan diblokir oleh `firestore.rules`. |

---

## 3. Peran Pengguna (RBAC) & Keamanan Sesi

### 3.1 Matriks Peran (Role-Based Access Control)

| Peran | Ruang Lingkup & Hak Akses |
| :--- | :--- |
| **Superadmin** (`admin` + `/system/bootstrap`) | Mengelola seluruh tenant toko & masa langganan, memantau kuota Spark Plan & kapasitas storage 1 GiB, melakukan Export/Restore JSON per toko maupun Full Database. Tidak mengakses operasional harian kecuali untuk administrasi/backup. |
| **Admin Toko** (`role: 'admin'`) | Mengelola seluruh modul aktif di tokonya: Dashboard (termasuk Top 10 Produk Terlaris), Master Barang, Cetak Barcode, Penjualan (`SalesEntryView`), Barang Masuk (`StockInView`), Reseller & Mitra, Hutang Stok, Laporan & Arsip Excel, Karyawan & Kartu QR, Presensi & Lembur, Kiosk Absensi, serta Manajemen User (`staff` & `attendance`). Satu-satunya peran toko yang melihat HPP Modal (`costPrice`), harga jual/reseller, edit harga jual manual, omzet, margin/profit, tagihan reseller, nominal lembur, dan status hutang stok. |
| **Staff Gudang** (`role: 'staff'`) | Terbatas pada 2 tab operasional **Penjualan** (packing resi keluar) dan **Barang Masuk** (restock fisik), melihat riwayat scan, memilih Sumber Order (Toko Utama / Reseller aktif), dan melihat stok fisik. **Dilarang keras** melihat HPP modal, harga jual, omzet, margin/profit, nominal tagihan reseller, maupun membuat/melunasi hutang stok. |
| **Petugas Absensi / Kiosk** (`role: 'attendance'`) | Terkunci dalam **Mode Kiosk 1 Menu** (hanya layar pemindaian QR absensi masuk/pulang). |

### 3.2 Keamanan Login & Manajemen Perangkat
1. **Lookup Username Terbatas:** Layar login membaca `/username_lookup/{username}` hanya untuk menampilkan sapaan nama toko sebelum login. `firestore.rules` hanya mengizinkan `allow get;` berdasarkan dokumen spesifik dan memblokir `allow list;` agar daftar username toko tidak dapat diunduh pihak luar.
2. **Kunci Sesi Perangkat (`activeDeviceId` & `activeSessions`):**
   - Untuk **`staff`** dan **`attendance`**: Kunci perangkat bersifat ketat **1-Perangkat-1-Akun** (`browserLocalPersistence` + ID perangkat di `localStorage`). Jika akun aktif di perangkat lain, login di perangkat baru ditolak dan hanya dapat di-reset oleh Admin Toko dari menu Manajemen User.
   - Untuk **`admin` (Admin Toko)**: Mendukung login hingga **maksimal 3 perangkat bersamaan** (`activeSessions`, maksimal 3 entri). Menggunakan sesi berbasis tab (`browserSessionPersistence` + `sessionStorage`) serta pembersihan sesi `keepalive` saat tab/browser ditutup dan deteksi sleep laptop—sehingga **ketika tab, browser, atau laptop ditutup, Admin otomatis keluar** dan slot perangkat dilepas kembali. Jika ke-3 slot perangkat penuh, perangkat ke-4 menampilkan opsi memilih sesi perangkat yang akan digantikan setelah verifikasi ulang password (`reauthenticateWithCredential`).

---

## 4. Spesifikasi Fungsional — Modul Stok & Penjualan

### 4.1 Dashboard Ringkasan
- Menampilkan ringkasan metrik operasional hari berjalan, daftar produk berstatus stok menipis (`isLowStock == true`) dengan pintasan langsung menuju menu **Barang Masuk** beserta barcode terkait, serta **Grafik Top 10 Produk Terlaris** (*Horizontal Bar Chart* responsif dengan filter *Hari Ini*, *7 Hari Terakhir*, dan *Bulan Ini*) yang dihitung langsung dari peta `productSales` pada koleksi `dailySummaries`.
- Badge notifikasi stok menipis pada navigasi menggunakan 1x query agregasi ringan `getCountFromServer`.

### 4.2 Master Barang (`ProductsView`)
- **Atribut Produk:** Kode Barcode (Code128), Nama Produk, `nama_lower`, Kategori, Tipe Dasar (`baseType`), Spesifikasi Dinamis (`customSpecs`, maks. 10 pasangan key-value), Stok Fisik, Minimum Stok (`minStock`), Harga Modal / HPP (`costPrice`, khusus `role: 'admin'` & tersembunyi total dari `staff`), Harga Jual Umum (`price`), dan Harga Reseller/Mitra opsional (`resellerPrice`; jika kosong atau `0` otomatis memakai `price`).
- **Nomor Urut Barcode Atomik:** Pembuatan kode barcode otomatis tidak menghitung jumlah dokumen (untuk mencegah duplikasi bila produk lama dihapus), melainkan menggunakan peta counter `barcodeSeq: { [prefix]: number }` pada `/stores/{storeId}/settings/counters` yang dinaikkan secara atomik dengan `runTransaction` + `increment(1)` (tetap mendukung mode manual/acak jika diaktifkan).
- **Pencarian Kata Tengah (`keywords` Array):** Saat produk disimpan/diedit, sistem membentuk array `keywords` berisi token huruf kecil (maks. 40 token, maks. 40 karakter/token) dari nama, kategori, dan tipe dasar. Pencarian pada Master Barang dan Cetak Barcode memakai query single-field `where('keywords', 'array-contains', primaryToken)` + penyaringan lanjutan di sisi klien tanpa composite index.

### 4.3 Cetak Barcode 1D & Panduan Printer Thermal (`BarcodePrintView`)
- Mencetak label barcode 1D format **Code128** per item dengan jumlah cetak yang dapat diatur.
- Dilengkapi tombol **"Panduan Setting Printer Thermal"** yang membuka modal instruksi singkat: ukuran kertas `50x30mm` / `40x30mm`, skala `100%`, margin `None`, dan mematikan opsi *Headers & Footers* pada dialog print browser.

### 4.4 Pemisahan Menu Penjualan (`SalesEntryView`) & Barang Masuk (`StockInView`)
- Menu operasional gudang dipisah menjadi 2 menu mandiri di sidebar & navigasi mobile (dan 2 tab pada workspace Staff Gudang): **Penjualan** (khusus barang keluar / packing resi) dan **Barang Masuk** (khusus restock / kulakan).
- **Input Hybrid Barcode Scanner + Autocomplete Manual (0 Server Read):** Kedua menu menyediakan satu kolom input terpadu yang dapat langsung ditembak USB/Bluetooth Scanner atau kamera (`html5-qrcode`) maupun diketik manual berdasarkan kata tengah nama barang atau kode SKU/barcode. Daftar saran otomatis (*autocomplete dropdown*) menampilkan kode SKU, nama barang, serta sisa stok secara instan dari memori sesi `masterDataCache.ts` dengan **0 tambahan *server read*** dan mendukung navigasi keyboard (`ArrowUp`, `ArrowDown`, `Enter`, `Escape`).
- **Menu Barang Masuk (`StockInView`):**
  - Menggunakan `runTransaction` untuk menambah stok fisik dan mencatat log `stockMovements` (`type: 'in'`).
  - Khusus `role: 'admin'`: dilengkapi input **Harga Modal (HPP) Terbaru** (yang otomatis memperbarui `costPrice` di master produk bila diubah) serta pilihan status pembayaran (**Lunas** atau **Hutang Stok** dengan opsi catatan supplier/tempo). Staff Gudang otomatis tercatat sebagai `paid` tanpa melihat HPP.
- **Menu Penjualan (`SalesEntryView`):**
  - Validasi **anti-resi-duplikat** dengan menjadikan `resiNumber` sebagai Document ID pada `/stores/{storeId}/salesOrders/{resiNumber}` di dalam `runTransaction`.
  - Pemilih **Sumber Order**: Default *"Toko Utama (Harga Umum)"* atau daftar toko/channel dari koleksi `resellers` (stok fisik tetap terpusat di 1 gudang utama).
  - **Harga Otomatis & Edit Harga Manual (Khusus Admin Toko):** Harga satuan otomatis terisi dari `resellerPrice` atau `price` sesuai Sumber Order, namun **Admin Toko dapat mengetik/mengedit harga jual per item secara manual** sebelum transaksi disimpan. Dokumen `salesOrders` menyimpan snapshot `costPrice`, `unitPrice`, `subtotalRevenue`, `subtotalCost`, `profit`, serta total paket (`totalRevenue`, `totalCost`, `totalProfit`).
  - **Privasi Staff:** Staff Gudang tetap dapat memilih Sumber Order saat scan resi tanpa melihat HPP, harga jual satuan, omzet, maupun margin/profit.
- **Rekap Harian Atomik (`dailySummaries/{dateKey}`):** Di dalam `runTransaction` yang sama saat menyimpan `salesOrders` atau `stockMovements`, sistem memperbarui `/stores/{storeId}/dailySummaries/{dateKey}` menggunakan `set(..., { merge: true })` dan `increment(...)` untuk `totalOrders`, `totalRevenue`, `totalCost`, `totalProfit`, `totalItemsOut`, `totalItemsIn`, rincian channel `mainStore` dan `resellers.{resellerId}` (`name`, `orders`, `items`, `revenue`, `cost`, `profit`), serta agregasi produk `productSales.{productId}` (`name`, `sku`, `qty`, `revenue`, `profit`). Seluruh penentuan `dateKey` memakai zona waktu **`Asia/Jakarta`** (`Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' })`).
- **Pembatalan Salah Scan / Void (Khusus Admin Toko):** Pada riwayat *Penjualan*, riwayat *Barang Masuk*, maupun *Laporan Penjualan*, Admin Toko dapat membatalkan `salesOrders` atau `stockMovements` akibat salah scan di dalam 1 `runTransaction` atomik (`stockVoid.ts`) yang mengembalikan stok fisik & saldo hutang produk, menghapus dokumen resi/mutasi terkait, dan mengoreksi `dailySummaries/{dateKey}` (`totalOrders`, `totalRevenue`, `totalCost`, `totalProfit`, `mainStore`, `resellers.{resellerId}`, serta `productSales.{productId}`) dengan aman agar tidak bernilai negatif.

### 4.5 Manajemen Reseller & Toko Channel (`ResellersView` — Khusus Admin Toko)
- CRUD daftar toko/channel mitra pada `/stores/{storeId}/resellers/{resellerId}` berisi `name`, `phone` (No. WA), `isActive`, `createdByUid`, `createdAt`, `updatedAt`.
- Dilengkapi panel **Performa & Margin per Toko / Channel** (*Hari Ini*, *30 Hari Terakhir*, *Bulan Ini*) yang dihitung dari `dailySummaries` untuk menampilkan **Total Paket/Resi, Total Unit Laku, Total Omzet, dan Total Margin/Profit** untuk Toko Utama maupun setiap reseller/channel tanpa memisahkan stok gudang utama.
- Daftar reseller dibagikan via listener sesi `onSnapshot` (`masterDataCache.ts`) dan disinkronkan ke `sessionStorage` agar perpindahan tab maupun proses transaksi tidak mengonsumsi *server read* Firestore berulang.

### 4.6 Hutang Stok (`StockDebtView` — Khusus Admin Toko)
- Menampilkan **dua sudut pandang**: ringkasan jumlah unit terhutang per produk (`debtStockQty`) dan daftar per log barang masuk yang berstatus `debt` atau `partial`.
- **Mekanisme Pelunasan:** Admin Toko dapat melunasi **secara bertahap/cicil** berdasarkan jumlah unit (`debtPaidQty` bertambah hingga `qty`) atau **langsung tandai lunas**, disertai catatan pelunasan (`debtNote`).
- Setiap pelunasan memperbarui `stockMovements` dan mengurangi `debtStockQty` pada dokumen produk secara atomik dalam transaksi.

### 4.7 Laporan Penjualan, Rekap Margin Channel & Arsip Data (`SalesReportView`)
- **Periode Default & Batas 90 Hari:** Saat pertama dibuka, laporan otomatis menampilkan periode **Bulan Ini**, dengan opsi ganti mode ke **Per Bulan** (maks. 3 bulan terakhir), **Harian**, atau **Rentang Tanggal** (maksimal 90 hari) disertai pengingat backup Excel bulanan.
- **Ringkasan Berbasis `dailySummaries`:** Kartu ringkasan (**Total Paket**, **Total Omzet**, **Total HPP Modal**, **Total Margin/Profit**, **Total Unit Masuk/Keluar**, dan **Rekap Performa & Margin per Toko/Reseller**) dihitung langsung dari koleksi `/stores/{storeId}/dailySummaries` pada rentang `dateKey` yang dipilih (maksimal 90 dokumen, bukan memindai ribuan dokumen `salesOrders`).
- **Filter Sumber Order:** Dropdown filter *Semua*, *Toko Utama*, atau per *Nama Reseller* (serta kartu rekap per channel yang dapat diklik) langsung memfilter ringkasan dengan **0 read tambahan** dan menyorot **Total Paket**, **Total Omzet**, serta **Total Margin/Profit**.
- **Paginasi Progresif (`limit(50)` + `startAfter`):** Tabel rincian paket resi dan rincian pergerakan stok dimuat bertahap maksimal **50 baris** per permintaan dengan tombol **"Muat Lebih Banyak"** (`startAfter`).
- **Export Excel (`.xlsx`):** Menggunakan `write-excel-file`, menyertakan kolom **"Sumber Order / Reseller"**, **"Total HPP (Rp)"**, **"Margin / Profit (Rp)"**, serta rincian barang keluar/masuk.
- **Arsip & Export Excel Bergulir Per Bulan (>6 atau >12 Bulan):** Pembersihan arsip dilakukan **per 1 bulan terpilih** secara bergulir (bulan ke-7+ atau ke-13+ ke belakang satu per satu) tanpa menarik 12 bulan sekaligus. Tombol hapus permanen bulan terkait **hanya aktif setelah Admin mengunduh file backup Excel (`.xlsx`) bulan tersebut** (maks. 800 dokumen/klik), dan **otomatis melewati (melindungi) log barang masuk yang status hutangnya belum lunas** (`debt`/`partial`).

---

## 5. Spesifikasi Fungsional — Modul Karyawan & Absensi Hybrid (QR + Code128)

### 5.1 Karyawan, Gaji Pokok & Kartu ID Hybrid (`EmployeesAndCardsView`)
- Pengelolaan data karyawan (`/stores/{storeId}/employees/{employeeId}`) melalui listener sesi `onSnapshot` (`masterDataCache.ts`): `employeeCode`, `name`, `position`, `department`, `dailyWage` (Gaji Harian Pokok dalam Rupiah), `overtimeRatePerHour` (Tarif Lembur/Jam khusus karyawan; jika kosong/0 otomatis memakai tarif default toko), dan status aktif (`isActive`).
- Mendukung tambah & edit data/gaji karyawan serta cetak **Kartu ID Hybrid** yang menampilkan **QR Code (`qrcode.react`) DAN Barcode 1D (`jsbarcode` format `CODE128`)** secara bersamaan agar terbaca baik oleh kamera HP/tablet maupun mesin laser scanner USB.

### 5.2 Pengaturan Jam Kerja, Rekap Gaji & Koreksi Manual (`AttendanceManagementView`)
- Konfigurasi `/stores/{storeId}/settings/attendance`: Jam Masuk Normal (`workStartTime`), Jam Pulang Normal (`workEndTime`), toleransi keterlambatan (`graceMinutes`), tarif lembur default per jam (`overtimeRatePerHour`), **jeda sebelum lembur berjalan (`overtimeBufferMinutes`, default `15` menit setelah jam pulang normal)**, dan **jeda cooldown anti double-scan (`doubleScanCooldownMinutes`, default `5` menit setelah clock-in)**.
- **Aturan Keterlambatan Tanpa Potongan Gaji:** Scan masuk yang melewati `workStartTime + graceMinutes` dicatat berstatus `late` (Terlambat) tanpa memotong gaji harian pokok (`dailyWage` tetap utuh 100%).
- **Input / Koreksi Manual Admin:** Modal **"Input / Koreksi Absen"** untuk melengkapi absen lupa bawa kartu / lupa scan pulang (menghitung ulang lembur otomatis sesuai buffer & tarif karyawan/toko) atau mencatat status `izin` / `sakit` dengan opsi centang **"Tetap Terima Gaji Pokok Harian"** (`wagePaid`).
- **Rekap Kehadiran, Penggajian & Export Excel (`.xlsx`):** Menampilkan ringkasan & sheet *"Rekap Gaji Karyawan"* berisi kolom **Hari Hadir, Jumlah Terlambat, Izin/Sakit, Total Gaji Pokok, Total Jam Lembur, Total Upah Lembur, dan Total Gaji Bersih (`Total Gaji Pokok + Total Upah Lembur`)**, serta panel **Arsip & Pembersihan Bergulir Per Bulan (>6–12 Bulan)** dengan syarat wajib unduh `.xlsx` bulan bersangkutan terlebih dahulu.

### 5.3 Kiosk Absensi Dual-Input & Efek Suara (`AttendanceKioskView`)
- Dapat dibuka oleh Admin Toko maupun akun khusus `attendance` (Mode Kiosk Mandiri).
- **Dual-Input Simultan:** Mengaktifkan kamera (`html5-qrcode`) untuk scan QR Code/Code128 secara langsung **bersamaan** dengan input keyboard/USB Barcode Scanner (auto-focus input + listener tombol `Enter` serta pembersihan spasi & huruf kapital otomatis).
- **Validasi Anti Double-Scan & Efek Suara:** Menolak scan kedua bila selisih waktu dari `checkInTime` masih di bawah `doubleScanCooldownMinutes` agar tidak salah tercatat sebagai absen pulang, serta menghasilkan umpan balik audio Web Audio API (*beep* sukses & *buzz* error) bersama banner konfirmasi hasil scan.
- **Validasi Waktu Server Anti-Manipulasi:** Setiap kali Kiosk melakukan sinkronisasi dan sebelum mencatat absen masuk/pulang, sistem menulis `serverNow: serverTimestamp()` ke `/stores/{storeId}/settings/server_clock` dan membacanya melalui `getDocFromServer` untuk menghitung selisih offset terhadap jam PC lokal. Penentuan keterlambatan, jam masuk, jam pulang, dan durasi lembur sepenuhnya mengacu pada **waktu server Firestore**.

---

## 6. Spesifikasi Konsol Superadmin & Backup/Restore Database

### 6.1 Manajemen Toko & Langganan (`SuperadminStoresView`)
- Tambah toko baru beserta akun Admin Toko awal, atur toggle modul (`stok`, `absensi`), perpanjang atau nonaktifkan langganan toko, serta kelola akun toko.

### 6.2 Backup & Restore JSON (`storeBackup.ts` & `SuperadminStoresView`)
1. **Export JSON Per Toko (Penuh 3 Bulan & Inkremental):**
   - **Mode Penuh 3 Bulan (`master_and_3months`):** Mengunduh 1 file JSON (`gudangin-backup-[id-toko]-[tanggal].json`) berisi profil toko, user toko, username lookup, seluruh data master (`products`, `resellers`, `employees`, `settings`), dan transaksi **3 bulan terakhir** (`stockMovements`, `salesOrders`, `attendanceLogs`, serta `dailySummaries`).
   - **Mode Inkremental (`incremental_store`):** Menyimpan timestamp `exportedAt` terakhir per toko di `localStorage` Superadmin dan menyediakan tombol **"Inkremental"** (`gudangin-backup-inc-[id-toko]-[tanggal].json`) yang hanya menarik transaksi baru/diubah setelah timestamp backup terakhir (termasuk pelunasan hutang `debtUpdatedAt`) beserta snapshot master terbaru agar jauh lebih hemat kuota *reads*.
2. **Export Full Backup JSON (`gudangin-backup-YYYY-MM-DD.json`):** Mengunduh seluruh koleksi root (`/stores`, `/users`, `/username_lookup`, `/system`) beserta seluruh subkoleksi tiap toko ke dalam satu file JSON terstruktur (`schemaVersion: 1`, timestamp berformat ISO 8601 UTC).
3. **Pengingat Jadwal Reset Kuota Firestore:** Panel Backup & Restore menampilkan catatan pengingat bahwa **kuota harian Firestore di-reset setiap sekitar pukul 14.00–15.00 WIB**, sehingga *Export Full Backup JSON* atau *Backup Inkremental* disarankan dilakukan di luar jam sibuk operasional gudang.
4. **Upload & Restore Backup JSON:**
   - Menampilkan **Preview Isi Backup** (tanggal backup, penanda mode inkremental/penuh, daftar nama toko, jumlah SKU, total transaksi) sebelum eksekusi.
   - Pilihan Mode Restore: **Restore 1 Toko Tertentu** (tanpa mengganggu data toko lain) atau **Restore Semua Toko**.
   - Menggunakan strategi **Timpa dokumen sama dan tambah yang hilang** (*upsert merge/set*) sehingga file backup penuh maupun inkremental dapat digabungkan dengan aman.
   - Penulisan dilakukan bertahap menggunakan *chunked* `writeBatch` (maksimal **450 dokumen per batch**), mengonversi otomatis string ISO UTC kembali menjadi objek `Timestamp` Firestore, menjaga keamanan `/system/bootstrap` agar tidak ditimpa, serta mengisi ulang `serverTimestamp()` pada dokumen `settings/server_clock`.

### 6.3 Monitor Kuota DB & Kapasitas Spark Plan (`QuotaMonitorPanel`)
- **Anti-Contention 5-Shard Counter:** Pencatatan metrik harian tidak menumpuk pada 1 dokumen tunggal. Sistem memilih acak 1 dari 5 shard (`/system_metrics/quota_{YYYY-MM-DD}_shard_{0..4}` berbasis zona waktu `Asia/Jakarta`), membuffering pembacaan di `sessionStorage` setiap 20 reads, dan menjumlahkan kelima shard (+ dokumen legacy bila ada) saat ditampilkan di panel Superadmin dengan keterangan jadwal reset **sekitar pukul 14.00–15.00 WIB**.
- **Pemantauan Storage 1 GiB:** Melacak estimasi total dokumen produk, transaksi, absensi, dan perkiraan pemakaian byte (`storage_summary`) dengan fitur kalibrasi agregat `getCountFromServer`.

### 6.4 Generator Kontrak Kerja Sama (`ContractGeneratorView` — Tab "Buat Kontrak")
- Berjalan **100% tanpa koleksi Firestore baru** (hemat kuota): data **Pihak Pertama** dan **Nomor Urut Kontrak Terakhir** disimpan di `localStorage` Superadmin, serta mendukung auto-fill opsional dari daftar `stores` yang sudah ada di memori.
- **Form Input & Logika Coret Otomatis:** Nomor surat otomatis (`001/GDN-SPK/[Romawi]/[Tahun]`), tanggal Indonesia & kota penandatanganan, identitas Pihak Pertama & Kedua, pilihan 2 modul dengan tampilan `<del>` coret otomatis bagi modul yang tidak dicentang, serta durasi & skema biaya (lunas di muka atau DP 50% + pelunasan 50%).
- **Live Preview A4 & Export PDF:** Pratinjau dokumen kontrak A4 berfont formal yang diperbarui real-time dan dapat diunduh sebagai file `.pdf` melalui `html2pdf.js`.

---

## 7. Arsitektur Data Firestore & Aturan Keamanan

### 7.1 Hierarki Koleksi
- `/system/bootstrap` — Pengunci inisialisasi Superadmin pertama (`allow create` hanya saat dokumen belum ada, `allow update, delete: false`).
- `/system_metrics/{metricId}` — Counter kuota 5-shard harian (`quota_YYYY-MM-DD_shard_0..4`) dan `storage_summary`.
- `/username_lookup/{username}` — Pemetaan username ke `authEmail`, `storeId`, `storeName`, `role` (`allow get` spesifik saja, `allow list: false`).
- `/users/{userId}` — Profil akun pengguna, role, `storeId`, dan `activeDeviceId`.
- `/stores/{storeId}` — Dokumen tenant toko, paket fitur, dan tanggal kedaluwarsa langganan.
  - `/stores/{storeId}/products/{productId}`
  - `/stores/{storeId}/stockMovements/{movementId}`
  - `/stores/{storeId}/salesOrders/{resiNumber}`
  - `/stores/{storeId}/dailySummaries/{dateKey}`
  - `/stores/{storeId}/resellers/{resellerId}`
  - `/stores/{storeId}/employees/{employeeId}`
  - `/stores/{storeId}/settings/{settingId}` (`attendance`, `counters`, `server_clock`)
  - `/stores/{storeId}/attendanceLogs/{logId}`

### 7.2 Prinsip Optimasi Spark Plan (Zero Composite Index Dependency & Cache-First Session)
- **Persistent Local Cache (`firebase.ts`):** Inisialisasi Firestore memakai `initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) })` untuk persistensi IndexedDB multi-tab.
- **Session-Shared `onSnapshot` Master Cache (`masterDataCache.ts`):** Data master `products` (hingga 300 SKU), `resellers`, dan `employees` dibagikan lintas komponen selama sesi login aktif melalui listener `onSnapshot` tunggal per koleksi (`!snap.metadata.fromCache` untuk pencatatan metrik), dibersihkan otomatis saat logout, serta menjaga pengecekan legacy index (`gudangin_idx_checked_{storeId}`) agar hanya berjalan satu kali per sesi tanpa menagih *server read* ulang saat berpindah tab.
- **Standarisasi Zona Waktu `Asia/Jakarta`:** Seluruh fungsi pembuat `dateKey`, `monthKey`, batas rentang tanggal, tampilan jam lokal, dan key shard kuota wajib memakai zona waktu eksplisit `Asia/Jakarta` (`Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' })`) agar transaksi pukul 00.00–06.59 WIB tidak bergeser ke tanggal kemarin.
- **Zero Composite Index:** Seluruh query `where(...)` / `orderBy(...)` dirancang hanya memakai **single-field index bawaan Firestore** sehingga tidak membutuhkan indeks komposit manual maupun rentan error indeks saat deployment baru.
- **Client-Side Refinement & Pre-Aggregation:** Penyaringan multi-kriteria (seperti multi-token `keywords` atau filter reseller pada range tanggal) diselesaikan di sisi klien setelah query berbatas (`limit`), sedangkan angka agregasi laporan ditarik dari `dailySummaries` (maks. 90 dokumen).

---

## 8. Stack Teknis & Batasan Operasional

| Aspek | Spesifikasi |
| :--- | :--- |
| **Frontend** | React 19, TypeScript, Vite 8, Tailwind CSS v4, Lucide Icons |
| **Backend & Database** | Firebase Authentication, Cloud Firestore (`persistentLocalCache`) + `firestore.rules` tervalidasi `@firebase/eslint-plugin-security-rules` |
| **Utilitas Utama** | `jsbarcode` (Code128), `qrcode.react` (QR Kartu ID), `html5-qrcode` (Kamera Scanner), `write-excel-file` (Export `.xlsx`), `html2pdf.js` (Export PDF Kontrak) |
| **Batas Spark Plan Target** | 50.000 reads/hari · 20.000 writes/hari · 20.000 deletes/hari · 1 GiB total storage (reset sekitar pukul 14.00–15.00 WIB) |
| **Batas Batch & Paginasi** | Maks. 50 baris/muat pada Laporan (`startAfter`); maks. 450 dokumen/`writeBatch` saat restore JSON; maks. 800 dokumen/eksekusi pembersihan arsip bulanan. |
