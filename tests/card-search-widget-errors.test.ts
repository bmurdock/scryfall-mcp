import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { CardSearchWidgetResource } from '../src/resources/card-search-widget.js';

type Listener = (event: { preventDefault(): void }) => void;

class FakeElement {
  value = '';
  disabled = false;
  textContent = '';
  className = '';
  readonly children: FakeElement[] = [];
  private readonly listeners = new Map<string, Listener>();

  append(...children: FakeElement[]) {
    this.children.push(...children);
  }

  replaceChildren() {
    this.children.length = 0;
  }

  addEventListener(event: string, listener: Listener) {
    this.listeners.set(event, listener);
  }

  submit() {
    this.listeners.get('submit')?.({ preventDefault() {} });
  }
}

async function renderWidget(callTool: ReturnType<typeof vi.fn>) {
  const elements = new Map<string, FakeElement>([
    ['cards', new FakeElement()],
    ['summary', new FakeElement()],
    ['query', new FakeElement()],
    ['submit', new FakeElement()],
    ['search-form', new FakeElement()],
  ]);
  const document = {
    getElementById(id: string) {
      return elements.get(id);
    },
    createElement() {
      return new FakeElement();
    },
    createTextNode(value: string) {
      const node = new FakeElement();
      node.textContent = value;
      return node;
    },
  };
  const window = {
    parent: {},
    openai: { callTool, toolOutput: {} },
    addEventListener() {},
  };
  const html = await new CardSearchWidgetResource().getData();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  if (!script) throw new Error('Widget script was not found');
  runInNewContext(script, { window, document, Error });

  return {
    elements,
    async submit(query: string) {
      elements.get('query')!.value = query;
      elements.get('search-form')!.submit();
      await new Promise(resolve => setTimeout(resolve, 0));
    },
  };
}

describe('card search widget failures', () => {
  it('renders a tool-returned follow-up error instead of leaving stale results', async () => {
    const widget = await renderWidget(vi.fn()
      .mockResolvedValueOnce({ structuredContent: { query: 'name:bolt', totalCards: 1, cards: [] } })
      .mockResolvedValueOnce({
        isError: true,
        content: [{ type: 'text', text: 'Invalid Scryfall query.' }],
      }));
    await widget.submit('name:bolt');
    await widget.submit('invalid query');

    expect(widget.elements.get('summary')!.textContent).toBe('Search failed: Invalid Scryfall query.');
    expect(widget.elements.get('cards')!.children).toHaveLength(0);
    expect(widget.elements.get('query')!.value).toBe('invalid query');
  });

  it('renders a rejected follow-up invocation error', async () => {
    const widget = await renderWidget(vi.fn().mockRejectedValue(new Error('Scryfall is unavailable')));
    await widget.submit('invalid query');

    expect(widget.elements.get('summary')!.textContent).toBe('Search failed: Scryfall is unavailable');
    expect(widget.elements.get('cards')!.children).toHaveLength(0);
    expect(widget.elements.get('query')!.value).toBe('invalid query');
  });
});
