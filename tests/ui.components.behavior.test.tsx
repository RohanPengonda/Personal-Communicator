import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Navbar, type ActiveTab } from '../src/components/layout/Navbar.tsx';
import { PasscodeGate } from '../src/components/layout/PasscodeGate.tsx';

type TestElement = React.ReactElement<Record<string, unknown>>;

function collectElements(node: React.ReactNode, tag: string): TestElement[] {
  const found: TestElement[] = [];

  const visit = (value: React.ReactNode): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!React.isValidElement(value)) return;

    const element = value as TestElement;
    if (element.type === tag) found.push(element);
    visit(element.props.children as React.ReactNode);
  };

  visit(node);
  return found;
}

function textOf(node: React.ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (!React.isValidElement(node)) return '';
  return textOf((node as TestElement).props.children as React.ReactNode);
}

function prop<T>(element: TestElement, name: string): T {
  return element.props[name] as T;
}

function buttonWithText(buttons: TestElement[], text: string): TestElement {
  const button = buttons.find((candidate) => textOf(candidate).includes(text));
  assert.ok(button, `button containing "${text}" was not rendered`);
  return button;
}

// React's server renderer owns the dispatcher while rendering, so stateful
// components cannot otherwise be invoked directly in a node:test file. This
// tiny harness supplies just useState and keeps state in a plain array, letting
// the tests drive the same handlers the browser would without a DOM.
function createStateHarness<TProps>(
  component: (props: TProps) => React.ReactNode,
  initialState: unknown[]
) {
  const state = [...initialState];
  let cursor = 0;
  const dispatcher = {
    useState(initial: unknown): [unknown, (next: unknown) => void] {
      const slot = cursor++;
      if (!(slot in state)) state[slot] = initial;
      return [
        state[slot],
        (next: unknown) => {
          state[slot] = typeof next === 'function'
            ? (next as (current: unknown) => unknown)(state[slot])
            : next;
        }
      ];
    }
  };

  const internals = React as unknown as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
  };

  return {
    state,
    render(props: TProps): React.ReactElement {
      cursor = 0;
      const key = '__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE';
      const previous = internals[key].H;
      internals[key].H = dispatcher;
      try {
        return component(props) as React.ReactElement;
      } finally {
        internals[key].H = previous;
      }
    }
  };
}

const formEvent = () => ({ preventDefault() {} }) as unknown as React.FormEvent<HTMLFormElement>;
const changeEvent = (value: string) =>
  ({ target: { value } }) as unknown as React.ChangeEvent<HTMLInputElement>;

test('Navbar tab buttons invoke setActiveTab with their tab id', () => {
  const selected: ActiveTab[] = [];
  const element = Navbar({
    activeTab: 'LIVE_COACH',
    setActiveTab: (tab) => selected.push(tab),
    onLock: () => {}
  });

  const buttons = collectElements(element, 'button');
  const tabs: Array<[string, ActiveTab]> = [
    ['Live Coach', 'LIVE_COACH'],
    ['Conversation', 'CONVERSATION'],
    ['Interview', 'INTERVIEW'],
    ['History', 'HISTORY'],
    ['Progress', 'PROGRESS']
  ];

  for (const [label, tab] of tabs) {
    const button = buttonWithText(buttons, label);
    prop<() => void>(button, 'onClick')();
  }

  assert.deepEqual(selected, tabs.map(([, tab]) => tab));
});

test('Navbar lock button invokes onLock', () => {
  let locks = 0;
  const element = Navbar({
    activeTab: 'HISTORY',
    setActiveTab: () => {},
    onLock: () => {
      locks += 1;
    }
  });

  const lock = collectElements(element, 'button')
    .find((button) => button.props.title === 'Lock the app (clear saved passcode)');
  assert.ok(lock);
  prop<() => void>(lock, 'onClick')();
  assert.equal(locks, 1);
});

test('PasscodeGate rejects an empty passcode without calling onUnlock', async () => {
  let unlockCalls = 0;
  const onUnlock = async () => {
    unlockCalls += 1;
  };
  const harness = createStateHarness(PasscodeGate, ['', '', false]);

  const form = collectElements(harness.render({ onUnlock }), 'form')[0];
  assert.ok(form);
  prop<(event: React.FormEvent<HTMLFormElement>) => void>(form, 'onSubmit')(formEvent());

  assert.equal(harness.state[1], 'Enter the passcode set in .env (APP_PASSCODE).');
  assert.equal(unlockCalls, 0);

  const html = renderToStaticMarkup(harness.render({ onUnlock }));
  assert.match(html, /gate-error/);
  assert.match(html, /Enter the passcode set in \.env \(APP_PASSCODE\)\./);
});

test('PasscodeGate trims the passcode, shows busy state, then recovers', async () => {
  const codes: string[] = [];
  let releaseUnlock!: () => void;
  const pending = new Promise<void>((resolve) => {
    releaseUnlock = resolve;
  });
  const onUnlock = async (code: string) => {
    codes.push(code);
    await pending;
  };
  const harness = createStateHarness(PasscodeGate, ['', '', false]);

  const input = collectElements(harness.render({ onUnlock }), 'input')[0];
  assert.ok(input);
  prop<(event: React.ChangeEvent<HTMLInputElement>) => void>(input, 'onChange')(
    changeEvent('  secret  ')
  );
  assert.equal(harness.state[0], '  secret  ');

  const form = collectElements(harness.render({ onUnlock }), 'form')[0];
  assert.ok(form);
  prop<(event: React.FormEvent<HTMLFormElement>) => void>(form, 'onSubmit')(formEvent());

  assert.equal(harness.state[2], true);
  const busyHtml = renderToStaticMarkup(harness.render({ onUnlock }));
  assert.match(busyHtml, /Unlocking…/);
  assert.match(busyHtml, /disabled/);
  assert.doesNotMatch(busyHtml, /gate-error/);

  releaseUnlock();
  await new Promise<void>((done) => setImmediate(done));

  assert.equal(harness.state[2], false);
  assert.deepEqual(codes, ['secret']);
  const doneHtml = renderToStaticMarkup(harness.render({ onUnlock }));
  assert.match(doneHtml, />Unlock</);
  assert.doesNotMatch(doneHtml, /disabled/);
  assert.doesNotMatch(doneHtml, /gate-error/);
});

test('PasscodeGate surfaces onUnlock errors and re-enables submit', async () => {
  const onUnlock = async () => {
    throw new Error('Wrong passcode');
  };
  const harness = createStateHarness(PasscodeGate, ['bad', '', false]);

  const form = collectElements(harness.render({ onUnlock }), 'form')[0];
  assert.ok(form);
  prop<(event: React.FormEvent<HTMLFormElement>) => void>(form, 'onSubmit')(formEvent());
  assert.equal(harness.state[2], true);

  await new Promise<void>((done) => setImmediate(done));

  assert.equal(harness.state[2], false);
  assert.equal(harness.state[1], 'Wrong passcode');
  const html = renderToStaticMarkup(harness.render({ onUnlock }));
  assert.match(html, /gate-error/);
  assert.match(html, /Wrong passcode/);
  assert.doesNotMatch(html, /disabled/);
});
