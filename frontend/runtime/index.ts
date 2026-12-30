import {initLanguage} from './i18n.ts';
import {bindMarkup} from './markup.ts';

initLanguage();
bindMarkup();
// Also cover the Edge app window. Leave right-click events available to the
// terminal and to any in-app menus.
document.addEventListener('contextmenu', event => event.preventDefault(), true);

export {language, saveLanguage, t} from './i18n.ts';
export {trapTab} from './focus.ts';
export {renderReply} from './codex-markdown.ts';
export {api} from './protocol.ts';
export {connectState} from './socket.ts';
export {TerminalView, newlineShortcut, saveNewlineShortcut} from './terminal.ts';
export {iterLeaves, findLeaf, findLeafByTerminal, allWorkspaceTerminals, summarize, displayState} from './layout.ts';
export {rendererMode, saveRenderer, hasNativeRenderer} from './native-renderer.ts';
