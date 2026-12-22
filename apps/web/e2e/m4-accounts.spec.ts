/** Password sign-in, as in production: first administrator, invitations, roles, sign-out, deleting an organization. */
import { bootstrapOrganization, createPrismaClient } from '@cie/db';
import { expect, test } from '@playwright/test';
import { PASSWORD_WEB_ORIGIN } from './stack';

test.use({ baseURL: PASSWORD_WEB_ORIGIN });
const db = createPrismaClient(process.env.CIE_E2E_DATABASE_URL);
test.afterAll(() => db.$disconnect());

test('invitation to deletion: join, invite, sign in, wrong password, roles, delete everything', async ({ page, browser }) => {
  const { token } = await bootstrapOrganization(db, { slug: 'e2e-org', name: 'E2E Org', email: 'root@e2e.example', displayName: 'Root' });
  // Nobody can use demo accounts here.
  await page.goto('/login');
  await expect(page.getByLabel('Password')).toBeVisible();
  await expect(page.getByText('Sign in as a demo user')).toHaveCount(0);

  await page.goto('/invitation#broken');
  await expect(page.getByRole('alert')).toContainText('incomplete');
  await page.goto('about:blank');
  await page.goto(`/invitation#${token}`);
  await expect(page.getByRole('heading', { name: 'Choose a password' })).toBeVisible();
  expect(page.url()).not.toContain(token);
  await page.getByLabel('Password', { exact: true }).fill('short');
  await expect(page.getByText('Use at least 12 characters.')).toBeVisible();
  await page.getByLabel('Password', { exact: true }).fill('a long enough phrase');
  await page.getByLabel('Repeat the password').fill('a different phrase!');
  await expect(page.getByText('The passwords are not the same.')).toBeVisible();
  await page.getByLabel('Repeat the password').fill('a long enough phrase');
  await page.getByRole('button', { name: 'Join' }).click();
  await expect(page.getByText('E2E Org')).toBeVisible();
  await expect(page.getByText('Demo mode')).toHaveCount(0);

  await page.getByRole('link', { name: 'Administration' }).click();
  await page.getByLabel('Email').fill('ana@e2e.example');
  await page.getByLabel('Name', { exact: true }).fill('Ana');
  await page.locator('form', { hasText: 'Invite someone' }).getByLabel('Role').selectOption('viewer');
  await page.getByRole('button', { name: 'Create invitation' }).click();
  const link = (await page.getByTestId('invitation-link').textContent())!.trim();
  await expect(page.getByRole('row', { name: /ana@e2e\.example/ })).toContainText('Invited');

  const other = await browser.newContext({ baseURL: PASSWORD_WEB_ORIGIN });
  const ana = await other.newPage();
  await ana.goto(link);
  await ana.getByLabel('Password', { exact: true }).fill('another long phrase');
  await ana.getByLabel('Repeat the password').fill('another long phrase');
  await ana.getByRole('button', { name: 'Join' }).click();
  await expect(ana.getByText('E2E Org')).toBeVisible();
  await expect(ana.getByRole('link', { name: 'Administration' })).toHaveCount(0);
  await ana.getByRole('button', { name: 'Sign out' }).click();
  await ana.getByLabel('Email').fill('ana@e2e.example');
  await ana.getByLabel('Password').fill('not the password');
  await ana.getByRole('button', { name: 'Sign in' }).click();
  await expect(ana.getByRole('alert')).toBeVisible();
  await ana.getByLabel('Password').fill('another long phrase');
  await ana.getByRole('button', { name: 'Sign in' }).click();
  await expect(ana.getByText('E2E Org')).toBeVisible();

  await page.reload();
  await page.getByText('Delete this organization').click();
  const remove = page.getByRole('button', { name: 'Delete everything' });
  await expect(remove).toBeDisabled();
  await page.getByLabel('Short name').fill('e2e-org');
  await remove.click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await ana.goto('/conversations');
  await expect(ana.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await other.close();
  expect(await db.organization.count({ where: { slug: 'e2e-org' } })).toBe(0);
});
