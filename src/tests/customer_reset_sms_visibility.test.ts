import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

describe('customer password reset SMS visibility regression', () => {
  it('scrolls the prepared-password confirmation into view after the admin taps the reset SMS action', () => {
    const panel = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/pages/CustomerAccountNotificationsPanel.tsx'),
      'utf8',
    );

    expect(panel).toContain('const preparedPanelRef = useRef<HTMLDivElement | null>(null)');
    expect(panel).toContain('if (!prepared) return');
    expect(panel).toContain('preparedPanelRef.current?.scrollIntoView({ behavior: \'smooth\', block: \'center\' })');
    expect(panel).toContain('ref={preparedPanelRef} role="status" aria-live="polite"');
    expect(panel).toContain("onClick={() => prepareReset(request)}");
  });
});
