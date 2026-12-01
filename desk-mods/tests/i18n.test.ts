import { expect, test } from 'claude-code/testing'
import { fmtMoney, fmtPct, makeT, TABLES } from '../hooks/i18n'

// The {placeholders} of a message, sorted: English and French must name exactly the same ones.
const holes = (text: string): string => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort().join(',')

test('every message has the same {placeholders} in English and in French', async () => {
  const keys = Object.keys(TABLES.en)
  expect(Object.keys(TABLES.fr).sort()).toEqual([...keys].sort())
  for (const key of keys) {
    expect([key, holes(TABLES.fr[key as keyof typeof TABLES.fr])]).toEqual([key, holes(TABLES.en[key as keyof typeof TABLES.en])])
  }
})

test('variables are filled in, in both languages', async () => {
  expect(makeT('en')('co.ask', { file: 'a.ts', min: 3, other: 'abc' })).toContain('a.ts')
  expect(makeT('fr')('co.ask', { file: 'a.ts', min: 3, other: 'abc' })).toContain('a.ts')
})

test('money and percentages follow the reader', async () => {
  expect(fmtMoney('en', 1.2)).toBe('$1.20')
  expect(fmtMoney('fr', 1.2)).toBe('1,20 $')
  expect(fmtMoney('en', 250)).toBe('$250')
  expect(fmtPct('en', 12)).toBe('12%')
  expect(fmtPct('fr', 12)).toBe('12 %')
})
