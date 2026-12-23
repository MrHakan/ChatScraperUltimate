import { $, h, notify, send } from './dom.js';

const GROUPS = { listen: 'What to listen for', twitch: 'Twitch', kick: 'Kick' };

function control(field) {
    const shared = { id: field.key, name: field.key };
    if (field.type === 'boolean') return h('input', { ...shared, type: 'checkbox', checked: field.value });
    if (field.type === 'list') return h('input', { ...shared, type: 'text', value: field.value.join(', '), placeholder: field.required ? '' : 'None', spellcheck: false, autocomplete: 'off' });
    return h('input', { ...shared, type: 'number', value: field.value ?? '', min: field.min, max: field.max, step: field.type === 'integer' ? 1 : 'any', placeholder: field.nullable ? 'No limit' : '', required: !field.nullable });
}

const row = (id, label, help, ...controls) => h('div', { className: 'field' },
    h('label', { htmlFor: id }, label), help && h('small', {}, help), h('div', { className: 'control' }, controls));

function readValue(field, input) {
    if (field.type === 'boolean') return input.checked;
    if (field.type === 'list') return input.value.split(/[,\s]+/).filter(Boolean);
    return input.value === '' ? null : Number(input.value);
}

export class SettingsDialog {
    constructor() {
        this.dialog = $('#settings');
        this.form = $('#settings-form');
        this.form.addEventListener('submit', event => { event.preventDefault(); this.#save(); });
    }

    update(settings) { this.settings = settings; }

    open() {
        const { fields, secrets } = this.settings;
        this.form.replaceChildren(
            h('h2', { id: 'settings-title' }, 'Settings'),
            ...Object.entries(GROUPS).map(([group, title]) => h('fieldset', {}, h('legend', {}, title),
                fields.filter(field => field.key.startsWith(`${group}.`)).map(field => row(field.key, field.label, field.help, control(field), field.unit && h('span', { className: 'unit' }, field.unit))))),
            h('fieldset', {}, h('legend', {}, 'Accounts and alerts'),
                h('small', {}, 'All optional. These stay in the config folder on this computer and are never shown again. A Twitch app lets the official API list every stream. Enter a single dash to remove a saved value.'),
                secrets.map(secret => row(secret.key, secret.label, null, h('input', { id: secret.key, name: secret.key, type: 'password', autocomplete: 'off', placeholder: secret.isSet ? 'Saved' : 'Not set' })))),
            h('div', { className: 'form-end' }, h('p', { id: 'settings-error', role: 'alert' }),
                h('button', { type: 'button', onclick: () => this.dialog.close() }, 'Cancel'), h('button', { type: 'submit', className: 'primary' }, 'Save settings')),
        );
        this.dialog.showModal();
    }

    async #save() {
        const { fields, secrets } = this.settings;
        const input = key => this.form.elements[key];
        const values = {};
        for (const field of fields) {
            const value = readValue(field, input(field.key));
            if (JSON.stringify(value) !== JSON.stringify(field.value)) values[field.key] = value;
        }
        const changed = {};
        for (const { key } of secrets) {
            const value = input(key).value.trim();
            if (value) changed[key] = value === '-' ? '' : value;
        }
        try {
            this.settings = await send('PATCH', '/api/settings', { values, secrets: changed });
            this.dialog.close();
            notify('Settings saved');
        } catch (error) { $('#settings-error').textContent = error.message; }
    }
}
