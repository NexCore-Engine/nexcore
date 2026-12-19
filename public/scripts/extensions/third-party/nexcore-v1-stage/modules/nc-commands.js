// NexCore v1 — Starter /nc-* Slash Commands
// Registers read-safe UI toggle shortcuts with SlashCommandParser so they appear in the Slash Palette.

import { SlashCommand } from '/scripts/slash-commands/SlashCommand.js';
import { SlashCommandParser } from '/scripts/slash-commands/SlashCommandParser.js';
import { ARGUMENT_TYPE, SlashCommandArgument } from '/scripts/slash-commands/SlashCommandArgument.js';

let registered = false;

function addIfMissing(props) {
    if (SlashCommandParser.commands?.[props.name]) return;
    SlashCommandParser.addCommandObject(SlashCommand.fromProps(props));
}

export function registerNexCoreSlashCommands({
    onToggleBio,
    onToggleStage,
    onToggleQueue,
    onSetSlashMode,
} = {}) {
    if (registered) return;
    registered = true;

    try {
        addIfMissing({
            name: 'nc-bio',
            returns: 'string',
            helpString: 'Toggle or set visibility of the NexCore BIO Readings biometric waveform HUD (#lodge-stage-biometrics-hud).',
            unnamedArgumentList: [
                SlashCommandArgument.fromProps({
                    description: 'on | off | toggle',
                    typeList: [ARGUMENT_TYPE.STRING],
                    isRequired: false,
                    defaultValue: 'toggle',
                    enumList: ['on', 'off', 'toggle'],
                }),
            ],
            callback: (_args, value) => {
                const mode = String(value || 'toggle').trim().toLowerCase();
                return onToggleBio ? String(onToggleBio(mode)) : '';
            },
        });

        addIfMissing({
            name: 'nc-stage',
            returns: 'void',
            helpString: 'Toggle or set visibility of the NexCore Character Stage sprite overlay.',
            unnamedArgumentList: [
                SlashCommandArgument.fromProps({
                    description: 'on | off | toggle',
                    typeList: [ARGUMENT_TYPE.STRING],
                    isRequired: false,
                    defaultValue: 'toggle',
                    enumList: ['on', 'off', 'toggle'],
                }),
            ],
            callback: (_args, value) => {
                const mode = String(value || 'toggle').trim().toLowerCase();
                onToggleStage?.(mode);
            },
        });

        addIfMissing({
            name: 'nc-queue',
            returns: 'void',
            helpString: 'Toggle or set visibility of the NexCore Group Queue panel.',
            unnamedArgumentList: [
                SlashCommandArgument.fromProps({
                    description: 'on | off | toggle',
                    typeList: [ARGUMENT_TYPE.STRING],
                    isRequired: false,
                    defaultValue: 'toggle',
                    enumList: ['on', 'off', 'toggle'],
                }),
            ],
            callback: (_args, value) => {
                const mode = String(value || 'toggle').trim().toLowerCase();
                onToggleQueue?.(mode);
            },
        });

        addIfMissing({
            name: 'nc-slash',
            returns: 'string',
            helpString: 'Switch the NexCore Slash Command Palette between basic and advanced modes.',
            unnamedArgumentList: [
                SlashCommandArgument.fromProps({
                    description: 'basic | advanced | toggle',
                    typeList: [ARGUMENT_TYPE.STRING],
                    isRequired: false,
                    defaultValue: 'toggle',
                    enumList: ['basic', 'advanced', 'toggle'],
                }),
            ],
            callback: (_args, value) => {
                const mode = String(value || 'toggle').trim().toLowerCase();
                return onSetSlashMode ? String(onSetSlashMode(mode)) : '';
            },
        });
    } catch (err) {
        console.warn('[nexcore-v1-stage] Failed to register /nc-* commands:', err);
    }
}
