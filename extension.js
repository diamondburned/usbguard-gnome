import GObject from 'gi://GObject';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';

import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {UsbguardClient, Target, Event, RuleId, deviceName, ruleTarget} from './usbguardClient.js';
import {applyAndReport} from './policy.js';
import {DeviceManager} from './deviceManager.js';
import {maybeRunSelfTest} from './selftest.js';

const ICON = 'drive-removable-media-usb-symbolic';

// Quick Settings entry: a single click-to-open button (no embedded list —
// device management happens in the full-screen DeviceManager). The subtitle
// shows an at-a-glance status and the button lights up when something's
// blocked.
const UsbguardToggle = GObject.registerClass(
class UsbguardToggle extends QuickSettings.QuickToggle {
    _init(client) {
        super._init({
            title: _('USBGuard'),
            iconName: ICON,
            toggleMode: false,
        });
        this._client = client;

        this.connect('clicked', () => this._openManager());

        this._sigs = [
            this._client.connect('policy-changed', () => this._syncStatus()),
            this._client.connect('device-policy-applied', () => this._syncStatus()),
            this._client.connect('device-presence-changed', () => this._syncStatus()),
            this._client.connect('ready', () => this._syncStatus()),
        ];

        this._syncStatus();
    }

    _openManager() {
        Main.panel.statusArea.quickSettings.menu.close();
        new DeviceManager(this._client).open(global.get_current_time());
    }

    // Refresh only the subtitle/highlight — no list building here.
    async _syncStatus() {
        if (!this._client.available) {
            this.subtitle = _('Unavailable');
            this.checked = false;
            return;
        }

        let devices;
        try {
            devices = await this._client.listDevices('match');
        } catch (e) {
            logError(e, 'usbguard-gnome: status listDevices failed');
            this.subtitle = _('Unavailable');
            this.checked = false;
            return;
        }

        const blocked = devices.filter(([, rule]) =>
            ruleTarget(rule) !== Target.ALLOW).length;
        this.subtitle = blocked > 0
            // Translators: %d is a device count
            ? _('%d blocked').format(blocked)
            : _('All allowed');
        // Light the button up when a device is blocked (needs attention).
        this.checked = blocked > 0;
    }

    destroy() {
        for (const id of this._sigs || [])
            this._client.disconnect(id);
        this._sigs = [];
        super.destroy();
    }
});

const UsbguardIndicator = GObject.registerClass(
class UsbguardIndicator extends QuickSettings.SystemIndicator {
    _init(client) {
        super._init();
        this._toggle = new UsbguardToggle(client);
        this.quickSettingsItems.push(this._toggle);
    }

    destroy() {
        this._toggle.destroy();
        super.destroy();
    }
});

export default class UsbguardExtension extends Extension {
    enable() {
        // Headless layout self-test (USBGUARD_SELFTEST=1); no-op otherwise.
        if (maybeRunSelfTest())
            return;

        this._client = new UsbguardClient();
        this._source = null;
        this._pendingInserts = new Set();

        this._presenceId = this._client.connect('device-presence-changed',
            (client, id, event) =>
                this._onPresence(id, event));

        this._appliedId = this._client.connect('device-policy-applied',
            (client, id, target, rule, ruleId) =>
                this._onPolicyApplied(id, target, rule, ruleId));

        this._indicator = new UsbguardIndicator(this._client);
        Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;

        if (this._presenceId)
            this._client.disconnect(this._presenceId);
        this._presenceId = 0;

        if (this._appliedId)
            this._client.disconnect(this._appliedId);
        this._appliedId = 0;

        this._pendingInserts?.clear();
        this._pendingInserts = null;

        this._client?.destroy();
        this._client = null;

        this._source?.destroy();
        this._source = null;
    }

    _onPresence(id, event) {
        if (event === Event.INSERT)
            this._pendingInserts.add(id);
        else if (event === Event.REMOVE)
            this._pendingInserts.delete(id);
    }

    _onPolicyApplied(id, target, rule, ruleId) {
        // Only prompt for newly inserted devices; ignore startup Present/Update.
        if (!this._pendingInserts.delete(id))
            return;
        if (target === Target.ALLOW)
            return;
        // Suppress prompts for devices matched by an explicit block/reject rule.
        if (ruleId !== RuleId.IMPLICIT && ruleId !== RuleId.ROOT)
            return;
        this._notifyBlocked(id, deviceName(rule, id));
    }

    _ensureSource() {
        if (!this._source) {
            this._source = new MessageTray.Source({
                title: _('USBGuard'),
                iconName: ICON,
            });
            this._source.connect('destroy', () => (this._source = null));
            Main.messageTray.add(this._source);
        }
        return this._source;
    }

    _notifyBlocked(id, name) {
        const source = this._ensureSource();
        const notification = new MessageTray.Notification({
            source,
            title: _('USB device blocked'),
            body: name,
            urgency: MessageTray.Urgency.CRITICAL,
            iconName: ICON,
        });

        // Each action authenticates via pkexec before taking effect.
        notification.addAction(_('Allow once'),
            () => applyAndReport(id, Target.ALLOW, false));
        notification.addAction(_('Allow always'),
            () => applyAndReport(id, Target.ALLOW, true));
        notification.addAction(_('Keep blocked'),
            () => applyAndReport(id, Target.BLOCK, true));

        source.addNotification(notification);
    }
}
