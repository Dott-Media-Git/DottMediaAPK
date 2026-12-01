import React, { useState } from 'react';
import { StyleSheet, Text, TextInput, View } from 'react-native';
import { DMButton } from '@components/DMButton';
import {
  checkCatalogVehicle, fetchMetaVehicleCatalogs, previewCatalogVehicle, submitCatalogVehicle,
  type MetaVehicleCatalog,
} from '@services/social';

const fields = [
  ['stockId', 'Stock ID'], ['title', 'Listing title'], ['description', 'Description'],
  ['make', 'Make'], ['model', 'Model'], ['year', 'Year'], ['vin', 'VIN or chassis number'],
  ['exteriorColor', 'Exterior color'], ['bodyStyle', 'Body style'], ['condition', 'Condition'],
  ['mileage', 'Mileage'], ['mileageUnit', 'Mileage unit'], ['price', 'Price'],
  ['currency', 'Currency code'], ['listingUrl', 'Public listing URL'], ['images', 'Public photo URLs'],
  ['streetAddress', 'Street address'], ['city', 'City'], ['region', 'Region or district'], ['country', 'Country code'],
] as const;
const hints: Record<string, string> = {
  bodyStyle: 'SUV, SEDAN, PICKUP, COUPE, HATCHBACK, WAGON, VAN, CONVERTIBLE or OTHER',
  condition: 'USED, NEW or CPO',
  mileageUnit: 'KM or MI',
  currency: 'For example, UGX or USD',
  country: 'For example, UG',
  images: 'One HTTPS URL per line, up to 10 photos',
};
const fieldsWithCodes = ['bodyStyle', 'condition', 'mileageUnit', 'currency', 'country'];
type Work = 'catalogs' | 'import' | 'submit' | 'status';
type SyncResult = { handle: string; catalogId: string; stockId: string; state: 'pending' | 'complete' | 'warnings' | 'failed'; warning: boolean };

export default function MetaVehicleCatalogPanel() {
  const [open, setOpen] = useState(false);
  const [work, setWork] = useState<Work | null>(null);
  const [catalogs, setCatalogs] = useState<MetaVehicleCatalog[]>([]);
  const [selected, setSelected] = useState<MetaVehicleCatalog | null>(null);
  const [canImport, setCanImport] = useState(false);
  const [importLink, setImportLink] = useState('');
  const [vehicle, setVehicle] = useState<Record<string, string>>({});
  const [operation, setOperation] = useState<'sync' | 'unavailable'>('sync');
  const [receipt, setReceipt] = useState<SyncResult | null>(null);
  const [error, setError] = useState('');

  async function run(type: Work, action: () => Promise<void>) {
    if (work) return;
    setWork(type);
    setError('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'The catalog request could not be completed.'); }
    finally { setWork(null); }
  }

  const loadCatalogs = () => run('catalogs', async () => {
    const data = await fetchMetaVehicleCatalogs();
    setCatalogs(data.catalogs);
    setCanImport(data.canImportCarMarket);
    setSelected(current => data.catalogs.find(catalog => catalog.id === current?.id) ?? null);
  });
  const importListing = () => run('import', async () => {
    const details = await previewCatalogVehicle(importLink.trim());
    setVehicle(Object.fromEntries(Object.entries(details).map(([field, value]) => [field, Array.isArray(value) ? value.join('\n') : value])));
    setOperation('sync');
  });
  function submit() {
    if (!selected) return;
    const catalogId = selected.id;
    const stockId = (vehicle.stockId ?? '').trim();
    return run('submit', async () => {
      const payload = operation === 'unavailable'
        ? { operation, stockId }
        : { ...vehicle, operation, stockId, images: (vehicle.images ?? '').split(/\r?\n/).map(url => url.trim()).filter(Boolean) };
      const result = await submitCatalogVehicle(catalogId, payload);
      setReceipt({ ...result, catalogId, stockId, state: 'pending' });
    });
  }
  function refreshStatus() {
    if (!receipt) return;
    return run('status', async () => {
      const result = await checkCatalogVehicle(receipt.catalogId, receipt.handle);
      setReceipt({ ...receipt, state: result.status });
    });
  }
  return <View style={styles.panel}>
    <DMButton title={open ? 'Hide vehicle catalog' : 'Meta Vehicle Catalog'} size="compact" disabled={Boolean(work)}
      onPress={() => { setOpen(!open); if (!open) void loadCatalogs(); }} />
    {open ? <View style={styles.content}>
      <Text style={styles.title}>Sync vehicles to Meta</Text>
      <Text style={styles.muted}>Choose a vehicle catalog managed by your Facebook business. Use the same stock ID when updating a vehicle.</Text>
      <DMButton title="Refresh catalogs" size="compact" loading={work === 'catalogs'} disabled={Boolean(work)} onPress={() => void loadCatalogs()} />
      {error ? <Text style={styles.error} accessibilityRole="alert">{error}</Text> : null}
      {!work && !error && !catalogs.length ? <Text style={styles.muted}>No vehicle catalogs found. Create or get access to a Vehicles catalog in Meta Commerce Manager, then refresh.</Text> : null}
      {catalogs.map(catalog => <DMButton key={catalog.id} size="compact"
        title={`${selected?.id === catalog.id ? 'Selected · ' : ''}${catalog.name} · ${catalog.businessName}`}
        disabled={Boolean(work)} onPress={() => setSelected(catalog)} />)}
      {selected ? <View style={styles.content}>
        {canImport && operation === 'sync' ? <View style={styles.content}>
          <Text style={styles.title}>Load a Car Market Place listing</Text>
          <TextInput style={styles.input} accessibilityLabel="Car Market Place listing URL"
            placeholder="https://app.dott-media.org/vehicle-detail?id=…" placeholderTextColor="#aeb9d7"
            autoCapitalize="none" value={importLink} onChangeText={setImportLink} />
          <DMButton title="Load listing details" size="compact" loading={work === 'import'} disabled={!importLink.trim() || Boolean(work)} onPress={() => void importListing()} />
        </View> : null}
        <DMButton title={operation === 'sync' ? 'Switch to mark unavailable' : 'Switch to sync listing'} size="compact" disabled={Boolean(work)}
          onPress={() => {setOperation(operation === 'sync' ? 'unavailable' : 'sync');setError('');}} />
        {operation === 'unavailable' ? <Text style={styles.muted}>Use the existing stock ID to mark a sold or withdrawn listing unavailable.</Text> : null}
        <View style={styles.fields}>{fields.filter(([key]) => operation === 'sync' || key === 'stockId').map(([key, label]) =>
          <View key={key} style={[styles.field, ['description', 'images'].includes(key) && styles.wide]}>
            <Text style={styles.title}>{label}</Text>
            <TextInput style={styles.input} accessibilityLabel={label} value={vehicle[key] || ''}
              placeholder={hints[key]} placeholderTextColor="#aeb9d7"
              multiline={key === 'description' || key === 'images'}
              onChangeText={value => setVehicle(current => ({ ...current, [key]: fieldsWithCodes.includes(key) ? value.toUpperCase() : value }))} />
          </View>)}</View>
        <DMButton title={operation === 'sync' ? 'Sync vehicle to Meta' : 'Mark unavailable on Meta'} size="compact"
          loading={work === 'submit'} disabled={Boolean(work) || !vehicle.stockId?.trim() || receipt?.state === 'pending'}
          onPress={() => void submit()} />
      </View> : null}
      {receipt ? <View style={styles.receipt} accessibilityLiveRegion="polite">
        <Text style={styles.title}>{receipt.stockId}</Text>
        <Text style={styles.muted}>{{
          pending: 'Meta accepted the request and is processing it.',
          complete: 'Meta confirmed the catalog update.',
          warnings: 'Meta completed the update with warnings. Review this vehicle in Commerce Manager.',
          failed: 'Meta rejected the update. Check the listing in Commerce Manager.',
        }[receipt.state]}</Text>
        {receipt.warning && receipt.state === 'pending' ? <Text style={styles.muted}>Meta returned a validation warning.</Text> : null}
        {receipt.state === 'pending' ? <DMButton title="Check Meta status" size="compact" loading={work === 'status'} disabled={Boolean(work)} onPress={() => void refreshStatus()} /> : null}
      </View> : null}
    </View> : null}
  </View>;
}

const styles = StyleSheet.create({
  panel: { marginTop: 10 },
  content: { gap: 10, marginTop: 8 },
  title: { color: '#f7f5ff', fontWeight: '700' },
  muted: { color: '#aeb9d7', lineHeight: 20 },
  error: { color: '#ff8d9f' },
  fields: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  field: { flexBasis: 185, flexGrow: 1, gap: 6 },
  wide: { flexBasis: '100%' },
  input: { padding: 10, minHeight: 44, backgroundColor: '#101833', color: '#f7f5ff', borderRadius: 10 },
  receipt: { padding: 12, gap: 8, backgroundColor: '#101833', borderRadius: 12 },
});
