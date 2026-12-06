import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { mockNetwork, NOW, pickPlace } from './mocks';

test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(NOW);
});

const compareRows = (page: import('@playwright/test').Page) => page.locator('section button[aria-pressed]');

test('flujo completo: origen → destino → rutas con riesgo → cambiar hora sin red', async ({ page }) => {
  const net = await mockNetwork(page);
  await page.goto('/');
  await pickPlace(page, 'Origen', 'Mál');
  await pickPlace(page, 'Destino', 'Gra');

  await expect(compareRows(page)).toHaveCount(2);
  // A las 16:40 la ruta A (Antequera) tiene rachas cruzadas: la costa (B) va primero.
  await expect(compareRows(page).first()).toContainText('A-7 · A-44');
  await expect(page.getByText('Ruta B: menor riesgo previsto')).toBeInViewport();
  await expect(page.getByText(/Tarda .+ más que la ruta A/)).toBeInViewport();
  await expect(page.getByText(/Racha cruzada de \d+ km\/h/).first()).toBeVisible();
  await expect(page).toHaveURL(/from=36\.7\d*.*M%C3%A1laga.*to=37\.1/);

  const before = net.external.length;
  const dial = page.getByRole('slider', { name: 'Hora de salida' });
  await dial.focus();
  for (let i = 0; i < 5; i++) await page.keyboard.press('PageUp');
  // Pasado el viento, la ruta rápida (A) vuelve a ser la primera… y sin ninguna petición nueva.
  await expect(compareRows(page).first()).toContainText('A-45 · A-92');
  await expect(page.getByText('No se aprecia una diferencia de riesgo')).toBeVisible();
  expect(net.external.slice(before)).toEqual([]);
  await expect(page).toHaveURL(/t=\d+/);
});

test('prueba una hora con menor riesgo para la ruta seleccionada sin cambiar de ruta ni pedir datos', async ({
  page,
}) => {
  const net = await mockNetwork(page);
  await page.goto('/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada&r=A');
  const later = page.getByRole('button', { name: /Probar/ });
  await expect(later).toBeVisible();
  await expect(page.getByText('¿Puedes salir más tarde?')).toBeVisible();
  await expect(page.getByText(/Ruta A: el riesgo previsto pasa de severo a bajo/)).toBeVisible();
  const nextTime = (await later.innerText()).replace('Probar ', '');
  const before = net.external.length;
  await later.click();
  const dial = page.getByRole('slider', { name: 'Hora de salida' });
  await expect(dial).toBeFocused();
  await expect(dial).toHaveAttribute('aria-valuetext', new RegExp(`Salida: ${nextTime}`));
  await expect(compareRows(page).filter({ hasText: 'A-45 · A-92' })).toHaveAttribute('aria-pressed', 'true');
  await expect(later).toHaveCount(0);
  expect(net.external.slice(before)).toEqual([]);
});

test('avisa al caducar la previsión y actualiza sin perder ruta ni hora', async ({ page }) => {
  const net = await mockNetwork(page);
  const t = NOW + 60 * 60_000;
  await page.goto(`/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada&t=${t}&r=A`);
  await expect(page.getByText('Ruta B: menor riesgo previsto')).toBeVisible();
  await page.clock.setFixedTime(NOW + 31 * 60_000);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  const refresh = page.getByRole('button', { name: 'Actualizar previsión' });
  await expect(refresh).toBeVisible();
  await expect(page.getByText(/menor riesgo previsto/)).toHaveCount(0);
  await expect(compareRows(page).filter({ hasText: 'A-45 · A-92' })).toContainText('Previsión anterior');
  const before = net.external.length;
  await refresh.click();
  await expect(page.getByText('Ruta B: menor riesgo previsto')).toBeVisible();
  await expect(refresh).toHaveCount(0);
  await expect(compareRows(page).filter({ hasText: 'A-45 · A-92' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(new RegExp(`t=${t}`));
  expect(net.external.slice(before).some((u) => /valhalla|osrm/.test(u))).toBe(false);
  expect(net.external.slice(before).some((u) => u.startsWith('api.open-meteo.com'))).toBe(true);
});

test('compara varios fenómenos por ruta y explica la leyenda', async ({ page }) => {
  await mockNetwork(page, { mixedHazards: true });
  await page.goto('/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada&r=A');
  const row = compareRows(page).filter({ hasText: 'A-45 · A-92' });
  await expect(row).toContainText('Poca visibilidad');
  await expect(row).toContainText('Lluvia');
  await expect(row).toContainText('Viento lateral');
  const hazards = page.getByRole('region', { name: 'Fenómenos previstos en la ruta A' });
  await expect(hazards).toContainText('12 mm/h');
  await expect(hazards).toContainText('80 m');
  await expect(hazards).toContainText('km ');
  const legend = page.locator('details').filter({ hasText: 'Qué significan los niveles' });
  if ((await legend.getAttribute('open')) === null) await legend.locator('summary').click();
  await expect(legend).toContainText('no la probabilidad de que llueva');
  await expect(legend).toContainText('Los avisos oficiales se muestran aparte');
});

test('si solo hay una ruta, explica que se puede probar otra hora', async ({ page }) => {
  await mockNetwork(page, { routing: 'single' });
  await page.goto('/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada');
  await expect(compareRows(page)).toHaveCount(1);
  await expect(page.getByText('Solo hemos encontrado una ruta')).toBeVisible();
  await expect(page.getByText(/Puedes mover la hora de salida/)).toBeVisible();
  await page.getByRole('button', { name: 'Cambiar hora' }).click();
  await expect(page.getByRole('slider', { name: 'Hora de salida' })).toBeFocused();
});

test('busca otra carretera solo al pulsar y compara sin cambiar de salida', async ({ page }) => {
  const net = await mockNetwork(page, { routing: 'single', additional: 'distinct' });
  await page.goto('/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada');
  const search = page.getByRole('button', { name: 'Buscar otra ruta' });
  const hour = page.getByRole('slider', { name: 'Hora de salida' });
  await expect(search).toBeVisible();
  expect(net.external.filter((u) => u.includes('/routed-car/'))).toHaveLength(0);
  const oldHour = await hour.getAttribute('aria-valuenow');
  await search.click();
  await expect(compareRows(page)).toHaveCount(2);
  await expect(compareRows(page).filter({ hasText: 'A-45 · A-92' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: 'Cambiar a la ruta B' })).toBeVisible();
  await expect(hour).toHaveAttribute('aria-valuenow', oldHour ?? '');
  expect(net.external.filter((u) => u.includes('/routed-car/'))).toHaveLength(1);
  expect(net.external.filter((u) => u.endsWith('/api/warnings'))).toHaveLength(2);
});

for (const additional of ['same', 'down'] as const) {
  test(`si el otro motor devuelve ${additional}, conserva la ruta inicial`, async ({ page }) => {
    await mockNetwork(page, { routing: 'single', ...(additional === 'down' ? { additional } : {}) });
    await page.goto('/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada');
    const search = page.getByRole('button', { name: 'Buscar otra ruta' });
    await search.click();
    await expect(
      page.getByText(additional === 'down' ? /No hemos podido ampliar/ : /no ha encontrado una ruta distinta/),
    ).toBeVisible();
    await expect(compareRows(page)).toHaveCount(1);
    await expect(search).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Cambiar hora' })).toBeEnabled();
  });
}

test('cambia de carretera desde la comparación, sin cambiar hora ni pedir otras rutas', async ({ page }) => {
  const net = await mockNetwork(page);
  await page.goto('/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada&r=A');
  const alternative = page.getByRole('button', { name: 'Cambiar a la ruta B' });
  await expect(alternative).toBeVisible();
  const dial = page.getByRole('slider', { name: 'Hora de salida' });
  const hour = await dial.getAttribute('aria-valuenow');
  const before = net.external.length;
  await alternative.click();
  await expect(compareRows(page).filter({ hasText: 'A-7 · A-44' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText(/^Ruta elegida: B/)).toBeFocused();
  await expect(dial).toHaveAttribute('aria-valuenow', hour ?? '');
  await expect(alternative).toHaveCount(0);
  expect(net.external.slice(before).some((u) => /valhalla|osrm/.test(u))).toBe(false);
});

test('la sección de fenómenos sigue ahí si solo hay poca visibilidad', async ({ page, isMobile }) => {
  await mockNetwork(page, { visibilityOnly: true, gustWindow: [0, 0] });
  await page.goto('/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada&r=A');
  const hazards = page.getByRole('region', { name: 'Fenómenos previstos en la ruta A' });
  await expect(hazards.getByRole('listitem')).toHaveCount(1);
  await expect(hazards).toContainText('Visibilidad de 220 m');
  await hazards.getByRole('button', { name: 'Ver en el mapa: Poca visibilidad' }).click();
  if (isMobile) await expect(page.locator('[data-snap="half"]')).toHaveCount(1);
});

test('si no hay riesgos destacados, muestra igualmente el detalle de la ruta', async ({ page }) => {
  await mockNetwork(page, { gustWindow: [0, 0] });
  await page.goto('/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada&r=A');
  const hazards = page.getByRole('region', { name: 'Fenómenos previstos en la ruta A' });
  await expect(hazards).toContainText('No hay fenómenos que destaquen con esta previsión');
});

test('la URL compartida reproduce la consulta sin teclear', async ({ page }) => {
  await mockNetwork(page);
  const t = NOW + 6 * 3_600_000;
  await page.goto(`/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada&t=${t}&r=B`);
  await expect(compareRows(page)).toHaveCount(2);
  await expect(page.getByRole('combobox', { name: 'Origen' })).toHaveValue('Málaga');
  await expect(page.locator('section button[aria-pressed="true"]')).toContainText('A-7 · A-44');
});

test('rutas caídas: mensaje claro y reintento', async ({ page }) => {
  await mockNetwork(page, { routing: 'down' });
  await page.goto('/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada');
  await expect(page.getByText('Los servidores de rutas no responden', { exact: false })).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByRole('button', { name: 'Reintentar' })).toBeVisible();
});

test('previsión caída: rutas sin riesgo calculado y aviso', async ({ page }) => {
  await mockNetwork(page, { weather: 'down' });
  await page.goto('/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada');
  await expect(compareRows(page)).toHaveCount(2);
  await expect(page.getByText('Sin previsión meteorológica ahora mismo', { exact: false })).toBeVisible();
  await expect(compareRows(page).first()).toContainText('Sin datos');
  await expect(page.getByText('Faltan datos para comparar el riesgo')).toBeVisible();
  await expect(page.getByText(/menor riesgo previsto/)).toHaveCount(0);
});

test('429 de la previsión: se reintenta y se informa sin romper', async ({ page }) => {
  await mockNetwork(page, { weather: 'rate_limited' });
  await page.goto('/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada');
  await expect(page.getByText('Demasiadas consultas seguidas', { exact: false })).toBeVisible({ timeout: 20_000 });
  await expect(compareRows(page)).toHaveCount(2);
});

test('sin violaciones de accesibilidad con resultados', async ({ page }) => {
  // Sin animaciones: axe mide el estado final (no un fundido a medias de las cifras o del trazado).
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await mockNetwork(page);
  await page.goto('/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada');
  await expect(compareRows(page)).toHaveCount(2);
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
});

test('avisos oficiales: la ruta que cruza la zona en la ventana muestra el aviso y su tramo', async ({ page }) => {
  const net = await mockNetwork(page);
  await page.goto('/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada&r=A');
  await expect(compareRows(page)).toHaveCount(2);
  const rowA = compareRows(page).filter({ hasText: 'A-45 · A-92' });
  await expect(rowA).toContainText('1 aviso');
  await expect(compareRows(page).filter({ hasText: 'A-7 · A-44' })).not.toContainText('aviso');
  await expect(page.getByText('1 aviso en tu ruta')).toBeVisible();
  await page.getByText('1 aviso en tu ruta').click();
  await expect(page.getByText(/Antequera · km \d+–\d+ · pasas hacia las/)).toBeVisible();
  await expect(
    page.locator('details').filter({ hasText: '1 aviso en tu ruta' }).getByText('Fuente: AEMET'),
  ).toBeVisible();
  expect(net.external.filter((url) => url.endsWith('/api/warnings'))).toHaveLength(1);
});

test('Worker caído: rutas y riesgo siguen y se avisa de que no hay avisos oficiales disponibles', async ({ page }) => {
  await mockNetwork(page, { warnings: 'down' });
  await page.goto('/?from=36.72130,-4.42140,M%C3%A1laga&to=37.17350,-3.59953,Granada');
  await expect(compareRows(page)).toHaveCount(2);
  await expect(page.getByText('Los avisos oficiales no están disponibles', { exact: false })).toBeVisible();
  const official = page.getByRole('link', { name: 'Ver avisos en AEMET' });
  await expect(official).toHaveAttribute('href', 'https://www.aemet.es/es/eltiempo/prediccion/avisos');
  await expect(official).toHaveAttribute('rel', /noreferrer/);
  await expect(page.getByRole('button', { name: /Probar/ })).toHaveCount(0);
});
