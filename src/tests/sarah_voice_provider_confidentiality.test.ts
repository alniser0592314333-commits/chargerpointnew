import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

describe('Sarah live voice provider confidentiality', () => {
  const source = fs.readFileSync(path.resolve(process.cwd(), 'supabase/functions/sarah-ai-voice/index.ts'), 'utf8');
  it('injects the shared provider-confidentiality policy into both live session prompts', () => {
    expect(source).toContain('import { SARAH_PROVIDER_CONFIDENTIALITY_INSTRUCTION } from "../_shared/ai/sarahIdentityPolicy.ts";');
    expect(source.match(/\$\{SARAH_PROVIDER_CONFIDENTIALITY_INSTRUCTION\}/g) || []).toHaveLength(2);
  });
});
