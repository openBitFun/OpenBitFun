// @vitest-environment jsdom

import { describe, it, expect, vi } from 'vitest';
import { useInputHistoryStore } from './inputHistoryStore';

describe('inputHistoryStore', () => {
  it('handles storage quota errors without throwing', () => {
    const storageSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(() => {
        throw new DOMException(
          'Storage quota exceeded',
          'QuotaExceededError'
        );
      });

    try {
      expect(() => {
        useInputHistoryStore
          .getState()
          .addMessage('test-session', 'Hello');
      }).not.toThrow();

      expect(
        useInputHistoryStore
          .getState()
          .getSessionHistory('test-session')
      ).toEqual(['Hello']);
    } finally {
      storageSpy.mockRestore();
      useInputHistoryStore.getState().clearHistory('test-session');
    }
  });
});