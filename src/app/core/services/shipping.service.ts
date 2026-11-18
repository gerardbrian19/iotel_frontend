import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import {
  collection,
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  writeBatch,
} from 'firebase/firestore';
import { Observable, defer } from 'rxjs';
import { FIRESTORE } from '../firebase/firebase';
import {
  CourierRates,
  SAMPLE_COURIERS,
  ShippingSettings,
  availableCouriers,
  toCourierRates,
  toShippingSettings,
} from '../shipping/shipping-calc';
import { AuthService } from './auth.service';

const COURIERS = 'couriers';
const SETTINGS = 'shippingConfig/settings';

/** The fields of a `couriers/{id}` document (the id is the document's). */
function toCourierDocument(courier: CourierRates) {
  const { id: _id, ...fields } = courier;
  return { ...fields, updatedAt: serverTimestamp() };
}

/**
 * Courier rate tables (`couriers/{id}`) and shipping settings (`shippingConfig/settings`), streamed while someone is
 * signed in. Until couriers are saved, `couriers` is empty and checkout uses the built-in sample rates. Staff and
 * admins edit them on the Shipping page; the rules reject everyone else.
 */
@Injectable({ providedIn: 'root' })
export class ShippingService {
  private readonly db = inject(FIRESTORE);
  private readonly auth = inject(AuthService);

  private readonly _couriers = signal<CourierRates[]>([]);
  private readonly _settings = signal<ShippingSettings>(toShippingSettings(undefined));
  private readonly _loading = signal(false);
  private readonly _error = signal(false);

  /** Saved couriers, active or not, in display order. Empty until the sample rates are saved. */
  readonly couriers = this._couriers.asReadonly();
  readonly settings = this._settings.asReadonly();
  readonly loading = this._loading.asReadonly();
  readonly error = this._error.asReadonly();
  /** True while checkout prices with the built-in sample couriers (nothing saved yet). */
  readonly usingSamples = computed(() => !this._loading() && this._couriers().length === 0);
  /** What customers can choose from. */
  readonly activeCouriers = computed(() => availableCouriers(this._couriers()));

  private readonly uid = computed(() => this.auth.currentUser()?.id ?? null);

  constructor() {
    effect((onCleanup) => {
      const uid = this.uid();
      untracked(() => {
        this._couriers.set([]);
        this._settings.set(toShippingSettings(undefined));
        this._error.set(false);
        this._loading.set(uid !== null);
      });
      if (!uid) return;

      const stopCouriers = onSnapshot(
        collection(this.db, COURIERS),
        (snapshot) => {
          this._couriers.set(
            snapshot.docs
              .map((d) => toCourierRates(d.id, d.data()))
              .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)),
          );
          this._error.set(false);
          this._loading.set(false);
        },
        (err) => {
          console.error('Could not load the courier rates', err);
          this._error.set(true);
          this._loading.set(false);
        },
      );
      const stopSettings = onSnapshot(
        doc(this.db, SETTINGS),
        (snap) => this._settings.set(toShippingSettings(snap.data())),
        (err) => console.error('Could not load the shipping settings', err),
      );
      onCleanup(() => {
        stopCouriers();
        stopSettings();
      });
    });
  }

  /** Saves the built-in sample couriers, so they can be edited (one batch: checkout never sees only some of them). */
  saveSamples(): Observable<void> {
    return defer(() => {
      const batch = writeBatch(this.db);
      for (const courier of SAMPLE_COURIERS) {
        batch.set(doc(this.db, COURIERS, courier.id), toCourierDocument(courier));
      }
      return batch.commit();
    });
  }

  saveCourier(courier: CourierRates): Observable<void> {
    return defer(() => setDoc(doc(this.db, COURIERS, courier.id), toCourierDocument(courier)));
  }

  saveSettings(settings: ShippingSettings): Observable<void> {
    return defer(() =>
      setDoc(doc(this.db, SETTINGS), { ...settings, updatedAt: serverTimestamp() }),
    );
  }
}
