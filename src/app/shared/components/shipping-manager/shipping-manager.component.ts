import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  linkedSignal,
  signal,
} from '@angular/core';
import { CurrencyPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { NzAlertModule } from 'ng-zorro-antd/alert';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzCheckboxModule } from 'ng-zorro-antd/checkbox';
import { NzIconModule } from 'ng-zorro-antd/icon';
import { NzInputModule } from 'ng-zorro-antd/input';
import { NzInputNumberModule } from 'ng-zorro-antd/input-number';
import { NzMessageService } from 'ng-zorro-antd/message';
import { NzSelectModule } from 'ng-zorro-antd/select';
import { NzSwitchModule } from 'ng-zorro-antd/switch';
import { NzTableModule } from 'ng-zorro-antd/table';
import { NzTabsModule } from 'ng-zorro-antd/tabs';
import { NzTagModule } from 'ng-zorro-antd/tag';
import { Observable } from 'rxjs';
import { Product } from '../../../core/models';
import { DELIVERY_ZONES } from '../../../core/orders/delivery-estimate';
import { ProductService } from '../../../core/services/product.service';
import { ShippingService } from '../../../core/services/shipping.service';
import {
  CourierRates,
  MAX_DIMENSION_CM,
  MAX_SHIPPING_FEE,
  MAX_WEIGHT_KG,
  SAMPLE_COURIERS,
  SHIPPING_ZONES,
  ShippingSettings,
  ShippingZone,
  estimateShipping,
} from '../../../core/shipping/shipping-calc';

type Measures = Pick<Product, 'weightKg' | 'lengthCm' | 'widthCm' | 'heightCm'>;
type WeightFilter = 'all' | 'missing' | 'set';

/**
 * Staff and admins: courier rate tables, shipping settings, product weights and a fee estimator
 * (`/admin/shipping`, `/staff/shipping`). Customers can't open it, and the rules reject their writes anyway.
 */
@Component({
  selector: 'app-shipping-manager',
  standalone: true,
  imports: [
    CurrencyPipe,
    FormsModule,
    NzAlertModule,
    NzButtonModule,
    NzCheckboxModule,
    NzIconModule,
    NzInputModule,
    NzInputNumberModule,
    NzSelectModule,
    NzSwitchModule,
    NzTableModule,
    NzTabsModule,
    NzTagModule,
  ],
  templateUrl: './shipping-manager.component.html',
  styleUrl: './shipping-manager.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ShippingManagerComponent {
  private readonly shipping = inject(ShippingService);
  private readonly products = inject(ProductService);
  private readonly msg = inject(NzMessageService);

  readonly zones = SHIPPING_ZONES;
  readonly zoneLabel = (zone: ShippingZone) => DELIVERY_ZONES[zone].label;
  readonly rateFields = [
    { key: 'baseFee', label: 'Base fee (₱)', step: 1 },
    { key: 'includedKg', label: 'Included (kg)', step: 0.5 },
    { key: 'stepKg', label: 'Every extra (kg)', step: 0.5 },
    { key: 'stepFee', label: 'Adds (₱)', step: 1 },
  ] as const;

  readonly loading = this.shipping.loading;
  readonly usingSamples = this.shipping.usingSamples;
  readonly busy = signal(false);

  /** Editable copies of the saved couriers (or the samples, read-only, until they are saved). */
  readonly drafts = linkedSignal(() =>
    (this.usingSamples() ? SAMPLE_COURIERS : this.shipping.couriers()).map((c) =>
      structuredClone(c),
    ),
  );

  readonly settingsDraft = linkedSignal<ShippingSettings>(() => ({
    ...this.shipping.settings(),
    remoteAreas: [...this.shipping.settings().remoteAreas],
  }));

  // ── Product weights ─────────────────────────────────────────────────────────

  readonly search = signal('');
  readonly weightFilter = signal<WeightFilter>('missing');
  /** Unsaved edits per product id. */
  readonly measureEdits = signal<Record<string, Measures>>({});
  readonly missingCount = computed(
    () => this.products.products().filter((p) => p.weightKg === null).length,
  );
  readonly productRows = computed(() => {
    const q = this.search().trim().toLowerCase();
    const filter = this.weightFilter();
    return this.products
      .products()
      .filter((p) => filter === 'all' || (filter === 'missing') === (p.weightKg === null))
      .filter((p) => !q || `${p.name} ${p.brand} ${p.model}`.toLowerCase().includes(q));
  });

  // ── Estimator ───────────────────────────────────────────────────────────────

  readonly estWeight = signal(1);
  readonly estZone = signal<ShippingZone>('metro-manila');
  readonly estRemote = signal(false);
  readonly estimates = computed(() => {
    const weightKg = this.estWeight();
    if (!(weightKg > 0)) return [];
    const line = { qty: 1, weightKg, lengthCm: null, widthCm: null, heightCm: null };
    return this.shipping
      .activeCouriers()
      .map((c) =>
        estimateShipping([line], this.estZone(), this.estRemote(), c, this.shipping.settings()),
      )
      .sort((a, b) => a.fee - b.fee);
  });

  private run(request: Observable<unknown>, done: string, after?: () => void): void {
    this.busy.set(true);
    request.subscribe({
      next: () => {
        this.busy.set(false);
        this.msg.success(done);
        after?.();
      },
      error: (err) => {
        console.error(err);
        this.busy.set(false);
        this.msg.error('Could not save. Check the values, or you may not have permission.');
      },
    });
  }

  saveSamples(): void {
    this.run(this.shipping.saveSamples(), 'Sample rates saved. You can edit them now.');
  }

  /** A problem with a courier's values, or null when they can be saved. */
  private courierProblem(c: CourierRates): string | null {
    if (!c.name.trim() || c.name.length > 60)
      return 'Enter the courier name (up to 60 characters).';
    for (const zone of this.zones) {
      const r = c.rates[zone];
      const label = this.zoneLabel(zone);
      if ([r.baseFee, r.stepFee].some((v) => !(v >= 0 && v <= MAX_SHIPPING_FEE)))
        return `${label}: fees must be ₱0 to ₱100,000.`;
      if (!(r.includedKg >= 0 && r.includedKg <= MAX_WEIGHT_KG))
        return `${label}: included weight must be 0 to 1,000 kg.`;
      if (!(r.stepKg > 0 && r.stepKg <= MAX_WEIGHT_KG))
        return `${label}: the extra-weight step must be more than 0 kg.`;
    }
    if (!(c.remoteSurcharge >= 0 && c.remoteSurcharge <= MAX_SHIPPING_FEE))
      return 'The remote-area surcharge must be ₱0 to ₱100,000.';
    if (!(c.volumetricDivisor >= 0 && c.volumetricDivisor <= 100000))
      return 'The volumetric divisor must be 0 (off) or a positive number, e.g. 3500.';
    return null;
  }

  saveCourier(c: CourierRates): void {
    const problem = this.courierProblem(c);
    if (problem) {
      this.msg.error(problem);
      return;
    }
    if (c.isActive === false && this.drafts().every((d) => d.id === c.id || !d.isActive)) {
      this.msg.warning('No courier is switched on now: customers cannot check out until one is.');
    }
    this.run(this.shipping.saveCourier({ ...c, name: c.name.trim() }), `${c.name} saved.`);
  }

  saveSettings(): void {
    const s = this.settingsDraft();
    if (!(s.defaultWeightKg > 0 && s.defaultWeightKg <= MAX_WEIGHT_KG)) {
      this.msg.error('The default weight must be more than 0 kg.');
      return;
    }
    if (!(s.packagingWeightKg >= 0 && s.packagingWeightKg <= MAX_WEIGHT_KG)) {
      this.msg.error('The packaging weight must be 0 to 1,000 kg.');
      return;
    }
    const remoteAreas = [...new Set(s.remoteAreas.map((a) => a.trim()).filter(Boolean))].slice(
      0,
      300,
    );
    this.run(this.shipping.saveSettings({ ...s, remoteAreas }), 'Shipping settings saved.');
  }

  measures(p: Product): Measures {
    return (
      this.measureEdits()[p.id] ?? {
        weightKg: p.weightKg,
        lengthCm: p.lengthCm,
        widthCm: p.widthCm,
        heightCm: p.heightCm,
      }
    );
  }

  setMeasure(p: Product, key: keyof Measures, value: number | null): void {
    this.measureEdits.update((edits) => ({
      ...edits,
      [p.id]: { ...this.measures(p), [key]: value && value > 0 ? value : null },
    }));
  }

  isEdited(p: Product): boolean {
    return p.id in this.measureEdits();
  }

  saveMeasures(p: Product): void {
    const m = this.measures(p);
    if (m.weightKg !== null && m.weightKg > MAX_WEIGHT_KG) {
      this.msg.error('The weight must be up to 1,000 kg.');
      return;
    }
    if ([m.lengthCm, m.widthCm, m.heightCm].some((v) => v !== null && v > MAX_DIMENSION_CM)) {
      this.msg.error('Each size must be up to 1,000 cm.');
      return;
    }
    this.run(this.products.setShippingDetails(p.id, m), `${p.name} saved.`, () =>
      this.measureEdits.update(({ [p.id]: _saved, ...rest }) => rest),
    );
  }
}
