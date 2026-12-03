// Full-screen, in-shell USB device manager. Opened from the Quick Settings
// menu, it gives the "manage everything" task the room the small toggle list
// can't: search, show/hide hubs, hub-tree indentation, per-device Allow/Block,
// and live updates. Built with St/Clutter (runs inside gnome-shell) and reuses
// the same read-only UsbguardClient and pkexec write path as the toggle.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {Target, deviceInfo} from './usbguardClient.js';
import {applyAndReport} from './policy.js';

const ICON = 'drive-removable-media-usb-symbolic';
const INDENT_PX = 22;

export const DeviceManager = GObject.registerClass(
class DeviceManager extends ModalDialog.ModalDialog {
    _init(client) {
        super._init({
            styleClass: 'usbguard-manager-dialog',
            destroyOnClose: true,
        });
        this._client = client;
        this._devices = [];
        this._showHubs = false;
        this._showOnboard = false;
        this._permanent = true;
        this._query = '';
        this._busy = false;
        this._queued = false;
        this._sizeId = 0;

        const content = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'usbguard-manager',
            // Let the dialog shrink-wrap its content instead of expanding to
            // fill the monitor — otherwise on wide displays the rows stretch
            // and the Allow/Block column drifts far from the device names.
            x_expand: false,
            y_expand: false,
        });
        this.contentLayout.add_child(content);

        // Header: title, search, and options popover button.
        this._header = new St.BoxLayout({
            style_class: 'usbguard-header',
            x_expand: true,
        });
        this._title = new St.Label({
            text: _('USB Devices'),
            style_class: 'usbguard-title',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._header.add_child(this._title);

        this._search = new St.Entry({
            hint_text: _('Search…'),
            can_focus: true,
            x_expand: true,
            style_class: 'usbguard-search',
        });
        this._search.clutter_text.connect('text-changed', () => {
            this._query = this._search.get_text().trim().toLowerCase();
            this._render();
        });
        this._header.add_child(this._search);

        this._optionsBtn = new St.Button({
            child: new St.Icon({
                icon_name: 'open-menu-symbolic',
                style_class: 'usbguard-options-icon',
            }),
            can_focus: true,
            toggle_mode: true,
            accessible_name: _('Options'),
            style_class: 'usbguard-options-btn',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._header.add_child(this._optionsBtn);

        this._optionsMenu = new PopupMenu.PopupMenu(this._optionsBtn, 1.0, St.Side.TOP, 0);
        this._optionsMenu.actor.add_style_class_name('usbguard-options-menu');
        this._optionsMenu.actor.hide();
        Main.uiGroup.add_child(this._optionsMenu.actor);
        this._menuManager = new PopupMenu.PopupMenuManager(this);
        this._menuManager.addMenu(this._optionsMenu);

        this._optionsMenu.connect('open-state-changed', (_menu, isOpen) => {
            this._optionsBtn.checked = isOpen;
        });
        this._optionsBtn.connect('clicked', () => {
            this._optionsMenu.toggle();
        });

        const addSwitch = (label, initial, onToggle) => {
            const item = new PopupMenu.PopupSwitchMenuItem(label, initial);
            // Keep the popover open while toggling options so multiple
            // switches can be flipped without reopening the menu.
            item.activate = () => item.toggle();
            item.connect('toggled', (_item, state) => onToggle(state));
            this._optionsMenu.addMenuItem(item);
            return item;
        };

        this._hubsItem = addSwitch(_('Show hubs'), false, state => {
            this._showHubs = state;
            this._render();
        });
        this._onboardItem = addSwitch(_('Show onboard'), false, state => {
            this._showOnboard = state;
            this._render();
        });
        this._optionsMenu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._permItem = addSwitch(_('Permanent rules'), true, state => {
            this._permanent = state;
        });

        content.add_child(this._header);

        // Scrollable device list.
        this._list = new St.BoxLayout({orientation: Clutter.Orientation.VERTICAL, style_class: 'usbguard-list'});
        this._scroll = new St.ScrollView({
            style_class: 'usbguard-scroll',
            x_expand: true,
            y_expand: true,
            hscrollbar_policy: St.PolicyType.AUTOMATIC,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        if (this._scroll.set_child)
            this._scroll.set_child(this._list);
        else
            this._scroll.add_actor(this._list);
        content.add_child(this._scroll);

        this._status = new St.Label({text: '', style_class: 'usbguard-status'});
        content.add_child(this._status);

        this.setButtons([{
            label: _('Close'),
            key: Clutter.KEY_Escape,
            action: () => {
                if (this._optionsMenu?.isOpen)
                    this._optionsMenu.close();
                else
                    this.close();
            },
        }]);

        // Live updates while the dialog is open.
        this._sigs = [
            this._client.connect('policy-changed', () => this._refresh()),
            this._client.connect('device-presence-changed', () => this._refresh()),
            this._client.connect('ready', () => this._refresh()),
        ];
        this.connect('destroy', () => {
            for (const id of this._sigs)
                this._client.disconnect(id);
            this._sigs = [];
            this._optionsMenu?.destroy();
            this._optionsMenu = null;
            this._menuManager = null;
            if (this._sizeId) {
                GLib.source_remove(this._sizeId);
                this._sizeId = 0;
            }
        });
    }

    open(timestamp, onPrimary) {
        this._monitor = Main.layoutManager.primaryMonitor;
        // Generous baseline so the first frame isn't clipped; _sizeList() then
        // shrinks the scroll to fit the actual content. A St.ScrollView ignores
        // CSS width/height, so its size MUST be forced via set_size() (measured
        // headlessly — CSS .style had no effect).
        if (this._monitor) {
            this._scroll.set_size(
                Math.min(Math.round(this._monitor.width * 0.7), 1000),
                Math.round(this._monitor.height * 0.6));
        }
        const ok = super.open(timestamp, onPrimary);
        this._refresh();
        return ok;
    }

    // Fit the scroll to the rows: measure the widest row's natural width and the
    // list's natural height, then force the size (set_size, not CSS — the
    // ScrollView ignores CSS sizing). Capped to the monitor, with horizontal
    // scroll as a safety net for an extreme hub tree. Deferred to idle so the
    // rows are laid out with real font metrics before we measure.
    _queueSizeList() {
        if (this._sizeId)
            GLib.source_remove(this._sizeId);
        this._sizeId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._sizeId = 0;
            this._sizeList();
            return GLib.SOURCE_REMOVE;
        });
    }

    _sizeList() {
        if (!this._monitor)
            return;
        const [, listNatWidth] = this._list.get_preferred_width(-1);
        const [, headerNatWidth] = this._header.get_preferred_width(-1);
        const [, natHeight] = this._list.get_preferred_height(listNatWidth);
        const maxWidth = Math.round(this._monitor.width * 0.9);
        const maxHeight = Math.round(this._monitor.height * 0.8);
        // +30 leaves room for the vertical scrollbar and border so they never
        // eat into the row and re-clip it. Also respect the header's natural
        // width so the title/search/options bar never truncates.
        const width = Math.max(460, Math.min(
            Math.max(Math.round(listNatWidth) + 30, Math.round(headerNatWidth)),
            maxWidth));
        const height = Math.max(160, Math.min(Math.round(natHeight) + 8, maxHeight));
        this._scroll.set_size(width, height);
    }

    // Re-fetch the device list from the daemon, then re-render. Coalesces
    // overlapping refreshes triggered by a burst of D-Bus signals.
    async _refresh() {
        if (!this._client.available) {
            this._devices = [];
            this._render();
            return;
        }
        if (this._busy) {
            this._queued = true;
            return;
        }
        this._busy = true;
        try {
            const raw = await this._client.listDevices('match');
            this._devices = raw.map(([id, rule]) => deviceInfo(id, rule));
        } catch (e) {
            logError(e, 'usbguard-gnome: manager listDevices failed');
            this._devices = [];
        } finally {
            this._busy = false;
        }
        this._render();
        if (this._queued) {
            this._queued = false;
            this._refresh();
        }
    }

    // Rebuild the visible rows from the cached device list (no daemon call).
    _render() {
        this._list.destroy_all_children();

        if (!this._client.available) {
            this._addPlaceholder(_('usbguard daemon unreachable'));
            this._status.text = '';
            return;
        }

        const all = this._devices;
        if (all.length === 0) {
            this._addPlaceholder(_('No devices'));
            this._status.text = '';
            return;
        }

        const searching = this._query.length > 0;
        let rows;
        if (this._showHubs && !searching) {
            // Full physical topology, indented by hub depth.
            rows = this._tree(all);
        } else {
            // Flat list. Hubs and allowed onboard devices hidden by default;
            // blocked devices and active search results always surface.
            let list = searching
                ? all.filter(d => this._matches(d))
                : all.filter(d =>
                    d.target !== Target.ALLOW ||
                    (!d.isHub && (this._showOnboard || !d.isOnboard)));
            list.sort((a, b) =>
                (a.target === Target.ALLOW ? 1 : 0) - (b.target === Target.ALLOW ? 1 : 0) ||
                a.name.localeCompare(b.name));
            rows = list.map(d => ({dev: d, depth: 0}));
        }

        if (rows.length === 0) {
            this._addPlaceholder(_('No matching devices'));
        } else {
            rows.forEach(({dev, depth}, i) => {
                const row = this._row(dev, depth);
                if (i % 2)
                    row.add_style_class_name('usbguard-row-alt');
                this._list.add_child(row);
            });
        }

        this._status.text = this._statusText(all);
        this._queueSizeList();
    }

    _statusText(all) {
        const hiddenHubs = !this._showHubs
            ? all.filter(d => d.target === Target.ALLOW && d.isHub).length
            : 0;
        const hiddenOnboard = !this._showOnboard
            ? all.filter(d => d.target === Target.ALLOW && !d.isHub && d.isOnboard).length
            : 0;
        const blocked = all.filter(d => d.target !== Target.ALLOW).length;
        const parts = [_('%d devices').format(all.length)];
        if (blocked)
            parts.push(_('%d blocked').format(blocked));
        if (hiddenHubs)
            parts.push(_('%d hubs hidden').format(hiddenHubs));
        if (hiddenOnboard)
            parts.push(_('%d onboard hidden').format(hiddenOnboard));
        return parts.join('  ·  ');
    }

    // Pre-order walk of the parent-hash tree; returns [{dev, depth}, …].
    _tree(all) {
        const byHash = new Map();
        for (const d of all) {
            if (d.hash)
                byHash.set(d.hash, d);
        }
        const children = new Map();
        const roots = [];
        for (const d of all) {
            if (d.parentHash && byHash.has(d.parentHash)) {
                if (!children.has(d.parentHash))
                    children.set(d.parentHash, []);
                children.get(d.parentHash).push(d);
            } else {
                roots.push(d);
            }
        }
        const cmp = (a, b) => a.port.localeCompare(b.port, undefined, {numeric: true});
        const visibleSet = new Set();
        const hasVisible = d => {
            const kids = children.get(d.hash) || [];
            let anyChild = false;
            for (const k of kids) {
                if (hasVisible(k))
                    anyChild = true;
            }
            const keep = d.target !== Target.ALLOW || this._showOnboard || !d.isOnboard || anyChild;
            if (keep)
                visibleSet.add(d);
            return keep;
        };
        for (const r of roots)
            hasVisible(r);

        const out = [];
        const walk = (d, depth) => {
            if (!visibleSet.has(d))
                return;
            out.push({dev: d, depth});
            for (const k of (children.get(d.hash) || []).sort(cmp))
                walk(k, depth + 1);
        };
        for (const r of roots.sort(cmp))
            walk(r, 0);
        return out;
    }

    _matches(d) {
        const q = this._query;
        return d.name.toLowerCase().includes(q) ||
            d.vidpid.toLowerCase().includes(q) ||
            d.port.toLowerCase().includes(q);
    }

    _row(dev, depth) {
        const row = new St.BoxLayout({
            style_class: dev.isHub ? 'usbguard-row usbguard-row-hub' : 'usbguard-row',
            x_expand: true,
        });
        if (depth > 0)
            row.style = `margin-left: ${depth * INDENT_PX}px;`;

        row.add_child(new St.Icon({
            icon_name: ICON,
            style_class: 'usbguard-row-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        text.add_child(new St.Label({
            text: dev.name || dev.vidpid || _('Device %s').format(dev.id),
            style_class: 'usbguard-row-name',
        }));
        const sub = [dev.vidpid];
        if (dev.port)
            sub.push(_('port %s').format(dev.port));
        if (dev.connectType && dev.connectType !== 'not used')
            sub.push(dev.connectType);
        text.add_child(new St.Label({
            text: sub.filter(Boolean).join('  ·  '),
            style_class: 'usbguard-row-sub',
        }));
        row.add_child(text);

        const allowed = dev.target === Target.ALLOW;
        const seg = new St.BoxLayout({
            style_class: 'usbguard-seg',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const allowBtn = new St.Button({
            label: _('Allow'),
            can_focus: true,
            style_class: allowed ? 'usbguard-seg-btn active-allow' : 'usbguard-seg-btn',
        });
        const blockBtn = new St.Button({
            label: _('Block'),
            can_focus: true,
            style_class: allowed ? 'usbguard-seg-btn' : 'usbguard-seg-btn active-block',
        });
        allowBtn.connect('clicked', () => this._setPolicy(dev, Target.ALLOW));
        blockBtn.connect('clicked', () => this._setPolicy(dev, Target.BLOCK));
        seg.add_child(allowBtn);
        seg.add_child(blockBtn);
        row.add_child(seg);

        return row;
    }

    _setPolicy(dev, target) {
        if (dev.target === target)
            return;
        // Fire and forget: the DevicePolicyChanged signal refreshes the list
        // once the daemon applies it; a cancelled auth prompt leaves the row
        // untouched, so there is nothing to revert.
        applyAndReport(dev.id, target, this._permanent);
    }

    _addPlaceholder(text) {
        this._list.add_child(new St.Label({text, style_class: 'usbguard-placeholder'}));
    }
});
