import { describe, it, expect } from 'vitest';
import { generateId, toR2Key, extractIdFromKey } from './storage';

describe('generateId', () => {
  it('extracts filename without .md extension', () => {
    expect(generateId('artifacts/patterns/cell-governance.md')).toBe('cell-governance');
  });

  it('handles paths with single segment', () => {
    expect(generateId('simple.md')).toBe('simple');
  });

  it('handles deeply nested paths', () => {
    expect(generateId('a/b/c/d/file.md')).toBe('file');
  });

  it('lowercases uppercase filenames', () => {
    expect(generateId('data/concepts/Patterns.md')).toBe('patterns');
  });

  it('slugifies spaces and special characters', () => {
    expect(generateId("docs/articles/DAOs aren't things... they are flows..md"))
      .toBe('daos-aren-t-things-they-are-flows');
  });

  it('slugifies spaces to hyphens', () => {
    expect(generateId('data/links/DAO Governance - Challenges, Ideas and Tools.md'))
      .toBe('dao-governance-challenges-ideas-and-tools');
  });

  it('names an index page after its folders, dropping the first ones when the ID gets too long', () => {
    expect(generateId('data/links/index.md')).toBe('data-links-index');
    const id = generateId('docs/dao-primitives/primitives-framework/concepts/group-phase/index.md');
    expect(id).toBe('dao-primitives-primitives-framework-concepts-group-phase-index');
    expect(id.length).toBeLessThanOrEqual(64);
  });

  it('truncates IDs exceeding 64 bytes', () => {
    const id = generateId('modular-politics-toward-a-governance-layer-for-online-communities.md');
    expect(new TextEncoder().encode(id).length).toBeLessThanOrEqual(64);
    expect(id.startsWith('modular-politics-toward-a-governance-layer-for-online-communit')).toBe(true);
  });

  it('does not end with a hyphen after truncation', () => {
    const id = generateId('modular-politics-toward-a-governance-layer-for-online-communities.md');
    expect(id.endsWith('-')).toBe(false);
  });

  it('accepts IDs at exactly 64 bytes', () => {
    const name = 'a'.repeat(64) + '.md';
    expect(generateId(name)).toBe('a'.repeat(64));
  });

  it('throws on paths that produce empty IDs', () => {
    expect(() => generateId('...md')).toThrow('Cannot generate valid ID');
  });
});

describe('toR2Key', () => {
  it('constructs correct R2 key', () => {
    expect(toR2Key('pattern', 'cell-governance')).toBe('content/pattern/cell-governance.json');
  });

  it('rejects path traversal with ..', () => {
    expect(() => toR2Key('pattern', '../secret')).toThrow('Invalid characters');
  });

  it('rejects path traversal with forward slash', () => {
    expect(() => toR2Key('pattern', 'a/b')).toThrow('Invalid characters');
  });

  it('rejects path traversal with backslash', () => {
    expect(() => toR2Key('pattern', 'a\\b')).toThrow('Invalid characters');
  });

  it('handles various content types', () => {
    expect(toR2Key('tag', 'dao')).toBe('content/tag/dao.json');
    expect(toR2Key('article', 'my-article')).toBe('content/article/my-article.json');
  });
});

describe('extractIdFromKey', () => {
  it('extracts ID from R2 key', () => {
    expect(extractIdFromKey('content/pattern/cell-governance.json')).toBe('cell-governance');
  });

  it('handles simple keys', () => {
    expect(extractIdFromKey('content/tag/dao.json')).toBe('dao');
  });
});
