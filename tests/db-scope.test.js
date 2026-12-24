'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDatabase } = require('../lib/db');

test('fresh Pabu database contains admin preferences, navigation, sessions and sync tables only', () => {
    const db = openDatabase(':memory:');
    try {
        const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name).sort();
        assert.deepEqual(names, [
            'admin_preferences', 'navigation_documents', 'navigation_receipts', 'sessions',
            'sync_devices', 'sync_invites', 'sync_receipts', 'sync_settings', 'sync_spaces'
        ]);
        assert.deepEqual(db.pragma('table_info(admin_preferences)').map(row => row.name),
            ['id', 'revision', 'display_name', 'show_clock', 'guest_editing']);
        assert.equal(db.prepare('SELECT count(*) FROM admin_preferences').pluck().get(), 1);
    } finally {
        db.close();
    }
});
