import {Lexer, type Token, type Tokens} from 'marked';

// Treat remote messages as data. Build only the elements we display, without
// parsing HTML, fetching embedded resources or navigating the desktop webview.
export function renderReply(body: HTMLElement, source: string, open: (url: string) => void) {
  function append(parent: HTMLElement, tokens: Token[]) {
    for (const token of tokens) {
      switch (token.type) {
        case 'space': case 'def': break;
        case 'text':
          if (token.tokens) append(parent, token.tokens);
          else parent.append(token.text);
          break;
        case 'escape': case 'html':
          parent.append(token.text);
          break;
        case 'hr': case 'br':
          parent.append(document.createElement(token.type));
          break;
        case 'paragraph': case 'heading': case 'blockquote':
        case 'strong': case 'em': case 'del': case 'list_item': {
          const tag = token.type === 'heading' ? 'h' + token.depth :
            token.type === 'paragraph' ? 'p' : token.type === 'list_item' ? 'li' : token.type;
          append(parent.appendChild(document.createElement(tag)), token.tokens ?? []);
          break;
        }
        case 'list': {
          const list = document.createElement(token.ordered ? 'ol' : 'ul');
          if (token.ordered && token.start !== 1) list.setAttribute('start', String(token.start));
          append(parent.appendChild(list), token.items);
          break;
        }
        case 'checkbox':
          parent.append(token.checked ? '☑ ' : '☐ ');
          break;
        case 'code': case 'codespan': {
          const host = token.type === 'code' ? parent.appendChild(document.createElement('pre')) : parent;
          host.appendChild(document.createElement('code')).textContent = token.text;
          break;
        }
        case 'table': {
          const wrap = parent.appendChild(document.createElement('div'));
          wrap.className = 'history-table';
          const table = wrap.appendChild(document.createElement('table'));
          const row = (section: HTMLTableSectionElement, cells: Tokens.TableCell[]) => {
            const tr = section.insertRow();
            for (const cell of cells) {
              const td = tr.appendChild(document.createElement(cell.header ? 'th' : 'td'));
              if (cell.align) td.style.textAlign = cell.align;
              append(td, cell.tokens);
            }
          };
          row(table.createTHead(), token.header);
          const tbody = table.createTBody();
          for (const cells of token.rows) row(tbody, cells);
          break;
        }
        case 'link': {
          if (!/^https?:\/\//i.test(token.href)) {
            append(parent, token.tokens ?? []);
            break;
          }
          const link = document.createElement('button');
          link.type = 'button';
          link.setAttribute('role', 'link');
          link.title = token.href;
          link.onclick = () => open(token.href);
          append(parent.appendChild(link), token.tokens ?? []);
          break;
        }
        case 'image':
          parent.append('[' + token.text + ']');
          break;
        default:
          parent.append(token.raw);
      }
    }
  }

  try {
    append(body, Lexer.lex(source, {gfm:true, breaks:true}));
  } catch {
    // One malformed message must not prevent paging through the thread.
    body.textContent = source;
    body.classList.add('literal');
  }
}
