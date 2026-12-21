import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Navbar } from '../src/components/layout/Navbar.tsx';
import { PasscodeGate } from '../src/components/layout/PasscodeGate.tsx';

test('Navbar renders tabs and marks the active tab', () => {
  const html = renderToStaticMarkup(
    React.createElement(Navbar, {
      activeTab: 'INTERVIEW',
      setActiveTab: () => {},
      onLock: () => {}
    })
  );

  assert.match(html, /Communication Coach/);
  for (const label of ['Live Coach', 'Conversation', 'Interview', 'History', 'Progress']) {
    assert.match(html, new RegExp(label));
  }
  // Active tab gets the emerald class in Navbar.tsx.
  assert.match(html, /bg-emerald-500[^"]*">\s*<svg[^>]*>[\s\S]*?<span[^>]*>Interview<\/span>/);
  assert.match(html, /title="Lock the app \(clear saved passcode\)"/);
});

test('PasscodeGate renders locked form controls', () => {
  const html = renderToStaticMarkup(
    React.createElement(PasscodeGate, {
      onUnlock: async () => {}
    })
  );

  assert.match(html, /Private access/);
  assert.match(html, /type="password"/);
  assert.match(html, /placeholder="Passcode"/);
  assert.match(html, /Unlock/);
  assert.doesNotMatch(html, /gate-error/);
});
