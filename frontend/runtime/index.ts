import {initLanguage} from './i18n.ts';
import {bindMarkup} from './markup.ts';

initLanguage();
bindMarkup();

export {language, saveLanguage, t} from './i18n.ts';
export {trapTab} from './focus.ts';
export {api} from './protocol.ts';
export {connectState} from './socket.ts';
export {TerminalView, newlineShortcut, saveNewlineShortcut} from './terminal.ts';
export {iterLeaves, findLeaf, findLeafByTerminal, allWorkspaceTerminals, summarize, displayState} from './layout.ts';
export {rendererMode, saveRenderer, hasNativeRenderer} from './native-renderer.ts';
