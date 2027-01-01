mod inbound;
mod provisioning;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let migrations = vec![
        tauri_plugin_sql::Migration {
            version: 1,
            description: "restaurant ERP core schema",
            sql: include_str!("../../../../database/sqlite/migrations/001_core.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 2,
            description: "authentication session cache schema",
            sql: include_str!("../../../../database/sqlite/migrations/002_authentication.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 3,
            description: "encrypted offline authorization cache",
            sql: include_str!("../../../../database/sqlite/migrations/003_offline_auth_cache.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 4,
            description: "atomic offline POS checkout",
            sql: include_str!("../../../../database/sqlite/migrations/004_pos_checkout.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 5,
            description: "POS customer permissions",
            sql: include_str!("../../../../database/sqlite/migrations/005_pos_permissions.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 6,
            description: "POS completion and void reversal",
            sql: include_str!("../../../../database/sqlite/migrations/006_order_lifecycle.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 7,
            description: "offline inventory management operations",
            sql: include_str!(
                "../../../../database/sqlite/migrations/007_inventory_management.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 8,
            description: "offline suppliers and purchasing",
            sql: include_str!("../../../../database/sqlite/migrations/008_purchasing.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 9,
            description: "stock transfers and discrepancies",
            sql: include_str!("../../../../database/sqlite/migrations/009_stock_transfers.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 10,
            description: "local printing and customer invoices",
            sql: include_str!("../../../../database/sqlite/migrations/010_printing_invoices.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 11,
            description: "durable sync metadata",
            sql: include_str!("../../../../database/sqlite/migrations/011_sync_engine.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 12,
            description: "separate cloud receipt from materialization state",
            sql: include_str!(
                "../../../../database/sqlite/migrations/012_sync_processing_state.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 13,
            description: "versioned materialization-ready sync event payloads",
            sql: include_str!(
                "../../../../database/sqlite/migrations/013_sync_event_contracts.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 14,
            description: "committed versioned POS result payloads",
            sql: include_str!(
                "../../../../database/sqlite/migrations/014_committed_event_payloads.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 15,
            description: "committed purchase receipt event payloads",
            sql: include_str!(
                "../../../../database/sqlite/migrations/015_purchase_receipt_event_v2.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 16,
            description: "committed stock transfer event producers v2",
            sql: include_str!(
                "../../../../database/sqlite/migrations/016_transfer_event_producers_v2.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 17,
            description: "committed inventory operation and count events v2",
            sql: include_str!(
                "../../../../database/sqlite/migrations/017_inventory_event_producers_v2.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 18,
            description: "committed purchasing operation events v2",
            sql: include_str!(
                "../../../../database/sqlite/migrations/018_purchasing_event_producers_v2.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 19,
            description: "committed printing job and attempt events v2",
            sql: include_str!(
                "../../../../database/sqlite/migrations/019_printing_event_producers_v2.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 20,
            description: "core master data and lifecycle event producers v2",
            sql: include_str!(
                "../../../../database/sqlite/migrations/020_core_event_producers_v2.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 21,
            description: "allow verified offline auth cache before device provisioning",
            sql: include_str!(
                "../../../../database/sqlite/migrations/021_unprovisioned_device_auth_cache.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 22,
            description: "track cloud application status checks",
            sql: include_str!(
                "../../../../database/sqlite/migrations/022_cloud_application_status.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 23,
            description: "capture committed inventory results for cloud application",
            sql: include_str!(
                "../../../../database/sqlite/migrations/023_committed_inventory_results.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 24,
            description: "preserve original audit identity for inbound inventory projections",
            sql: include_str!(
                "../../../../database/sqlite/migrations/024_inbound_inventory_projection.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 25,
            description: "inbound projection guards for sales, purchasing, transfers and printing",
            sql: include_str!(
                "../../../../database/sqlite/migrations/025_inbound_projection_guards.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 26,
            description: "enforce append-only stock movements on update",
            sql: include_str!(
                "../../../../database/sqlite/migrations/026_stock_movements_immutable.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 27,
            description: "add minimal product modifier catalog",
            sql: include_str!("../../../../database/sqlite/migrations/027_product_modifiers.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 28,
            description: "allow voiding completed paid orders and fix void value rounding",
            sql: include_str!("../../../../database/sqlite/migrations/028_void_completed_orders.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 29,
            description: "normalize recipe effective_at timestamp comparisons in pos_order_requirements",
            sql: include_str!(
                "../../../../database/sqlite/migrations/029_fix_recipe_effective_timestamp.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 30,
            description: "add product kitchen print flag (default off) and discount presets",
            sql: include_str!(
                "../../../../database/sqlite/migrations/030_kitchen_print_and_discount_presets.sql"
            ),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
        tauri_plugin_sql::Migration {
            version: 31,
            description: "add config sync state table for versioned cloud config synchronization",
            sql: include_str!("../../../../database/sqlite/migrations/031_config_sync_state.sql"),
            kind: tauri_plugin_sql::MigrationKind::Up,
        },
    ];
    tauri::Builder::default()
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations("sqlite:restaurant.db", migrations)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            provisioning::install_provisioning_snapshot,
            inbound::apply_cloud_change
        ])
        .setup(|app| {
            let path = app.path().app_config_dir()?.join("restaurant.db");
            provisioning::recover_app_data_database(&path).map_err(std::io::Error::other)?;
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.maximize();
                let _ = window.show();
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Restaurant POS");
}
