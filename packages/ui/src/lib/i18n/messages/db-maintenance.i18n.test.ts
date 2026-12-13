import { describe, expect, test } from 'bun:test';

import { dbMaintenanceI18n } from './db-maintenance.i18n';

const locales = ['en', 'de', 'fr', 'nl', 'es', 'gl', 'it', 'ja', 'pt-BR', 'uk', 'ko', 'pl', 'zh-CN', 'zh-TW', 'tr', 'ar', 'he'] as const;

describe('db maintenance translations', () => {
  test('every locale has every key, translated', () => {
    const english = Object.entries(dbMaintenanceI18n.en);
    for (const locale of locales) {
      const dictionary = new Map<string, string>(Object.entries(dbMaintenanceI18n[locale]));
      expect([...dictionary.keys()].sort()).toEqual(english.map(([key]) => key).sort());
      for (const [key, englishText] of english) {
        expect(dictionary.get(key)?.trim()).toBeTruthy();
        if (locale !== 'en') {
          expect(`${locale} ${key}: ${dictionary.get(key)}`).not.toBe(`${locale} ${key}: ${englishText}`);
        }
      }
    }
  });
});
