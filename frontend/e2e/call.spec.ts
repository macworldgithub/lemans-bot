import { expect, test } from '@playwright/test';

test('caller asks the Saturday hours, Chloe answers, then hangs up on goodbye', async ({ page, request }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Start Demo Call' }).click();

  await expect(page.getByRole('button', { name: 'End Call' })).toBeVisible();
  await expect(page.getByText('Live transcript')).toBeVisible();

  // Greeting from the agent.
  await expect(page.getByText(/(virtual assistant|I'm Chloe)/i).first()).toBeVisible({ timeout: 30_000 });

  // The fake microphone asks "What time are you open on Saturday?" ~15 s in. GPT-Live's caller
  // transcript sometimes drops the last words or splits the question in two, so match its start.
  await expect(page.getByText(/time are you/i).first()).toBeVisible({ timeout: 40_000 });

  // Answer comes from the client's opening-hours calendar: Saturdays in 2026 are 10am – 11pm.
  await expect(page.getByText(/(10|ten)\b.*(11|eleven)/i).first()).toBeVisible({ timeout: 30_000 });

  // Beside the transcript: the facts always in Chloe's prompt, then what was looked up for the
  // question (the hours from the calendar).
  await expect(page.getByTestId('lookup-card')).toBeVisible();
  await expect(page.getByTestId('lookup-note').filter({ hasText: /Hours:/ }).first()).toBeVisible();

  // The monitor API saw the same call with both sides of the conversation and the lookups.
  const { calls } = await (await request.get('/api/calls')).json();
  const call = calls[0];
  expect(call.source).toBe('web');
  expect(call.lines.some((l: { role: string; text: string }) => l.role === 'user' && /time are you/i.test(l.text))).toBe(true);
  expect(call.lookups.some((l: { kind: string; hours?: string }) => l.kind === 'note' && l.hours)).toBe(true);

  // Caller says goodbye ~14 s later; Chloe says bye and ends the call herself (end_call tool).
  await expect(page.getByText('Call ended')).toBeVisible({ timeout: 45_000 });
  await expect(page.getByRole('button', { name: 'Start Demo Call' })).toBeVisible();

  // The caller must hear a goodbye before the line drops: the last line is Chloe's.
  const after = await (await request.get('/api/calls')).json();
  const lines: { role: string; text: string }[] = after.calls[0].lines;
  expect(lines.at(-1)?.role).toBe('bot');
  expect(lines.at(-1)?.text.trim().length).toBeGreaterThan(3);
});
