'use client';

import { useState, type FormEvent, type ReactNode } from 'react';
import { parseMinorUnits, workspaceRequest, type WorkspaceRow } from './workspace-data';

type FormProps = { onSaved: () => void; onCancel: () => void };

function variantLabel(item: WorkspaceRow) {
  return `${String(item.product_name)} · ${String(item.name)} [${String(item.code)}]${Number(item.is_new) === 1 ? ' · New' : ''}`;
}

function FormFrame({
  children,
  onSubmit,
  onCancel,
  busy,
  error,
}: {
  children: ReactNode;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void;
  busy: boolean;
  error: string;
}) {
  return (
    <form className="area-form" onSubmit={onSubmit}>
      {children}
      {error && (
        <p className="form-error form-wide" role="alert">
          {error}
        </p>
      )}
      <div className="form-actions form-wide">
        <button disabled={busy}>{busy ? 'Saving…' : 'Save'}</button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function useSubmit(onSaved: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(
    event: FormEvent<HTMLFormElement>,
    save: (data: FormData) => Promise<unknown>,
  ) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await save(data);
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save changes.');
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, submit };
}

export function IngredientForm({ units, ...props }: FormProps & { units: WorkspaceRow[] }) {
  const form = useSubmit(props.onSaved);
  return (
    <FormFrame
      {...form}
      onCancel={props.onCancel}
      onSubmit={(event) =>
        void form.submit(event, (data) =>
          workspaceRequest('management/ingredients', 'POST', Object.fromEntries(data)),
        )
      }
    >
      <label>
        Ingredient name
        <input name="name" required maxLength={191} />
      </label>
      <label>
        Code
        <input name="code" required pattern="[A-Za-z0-9_\-]{1,40}" />
      </label>
      <label>
        Base unit
        <select name="unitId" defaultValue="" required>
          <option value="" disabled>
            Select unit
          </option>
          {units.map((unit) => (
            <option key={String(unit.id)} value={String(unit.id)}>
              {String(unit.name)}
            </option>
          ))}
        </select>
      </label>
    </FormFrame>
  );
}

export function BranchForm({
  branch,
  ...props
}: FormProps & { branch?: WorkspaceRow | undefined }) {
  const form = useSubmit(props.onSaved);
  return (
    <FormFrame
      {...form}
      onCancel={props.onCancel}
      onSubmit={(event) =>
        void form.submit(event, (data) =>
          workspaceRequest(
            branch ? `management/branches/${String(branch.id)}` : 'management/branches',
            branch ? 'PATCH' : 'POST',
            Object.fromEntries(data),
          ),
        )
      }
    >
      <label>
        Branch name
        <input name="name" defaultValue={String(branch?.name ?? '')} required maxLength={191} />
      </label>
      {!branch && (
        <label>
          Code
          <input name="code" required pattern="[A-Za-z0-9_\-]{1,40}" />
        </label>
      )}
      <label>
        Timezone
        <input name="timezone" defaultValue={String(branch?.timezone ?? 'Asia/Karachi')} required />
      </label>
      {branch && (
        <label>
          Status
          <select name="status" defaultValue={String(branch.status)}>
            <option value="active">Active</option>
            <option value="inactive">Inactive</option>
          </select>
        </label>
      )}
    </FormFrame>
  );
}

export function ExpenseForm({
  branches,
  categories,
  expense,
  ...props
}: FormProps & {
  branches: WorkspaceRow[];
  categories: string[];
  expense?: WorkspaceRow | undefined;
}) {
  const form = useSubmit(props.onSaved);
  const now = new Date();
  const initialDate = expense?.incurred_at
    ? String(expense.incurred_at).slice(0, 10)
    : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const initialCategory = expense?.category
    ? String(expense.category)
        .replace(/^Operating - /i, '')
        .trim()
        .replace(/ /g, '_')
        .toLowerCase()
    : '';
  const initialAmount =
    expense?.amount_minor !== undefined
      ? (() => {
          const n = BigInt(String(expense.amount_minor));
          return `${(n / 100n).toString()}.${(n % 100n).toString().padStart(2, '0')}`;
        })()
      : '';
  return (
    <FormFrame
      {...form}
      onCancel={props.onCancel}
      onSubmit={(event) =>
        void form.submit(event, (data) =>
          workspaceRequest(
            expense ? `expenses/${encodeURIComponent(String(expense.id))}` : 'expenses',
            expense ? 'PATCH' : 'POST',
            {
              ...(expense ? {} : { branchId: data.get('branchId') }),
              category: data.get('category'),
              description: data.get('description'),
              amountMinor: parseMinorUnits(String(data.get('amount'))),
              incurredAt: new Date(`${String(data.get('date'))}T12:00:00`).toISOString(),
            },
          ),
        )
      }
    >
      {!expense && (
        <label>
          Branch
          <select
            name="branchId"
            required
            defaultValue={branches.length === 1 ? String(branches[0]?.id) : ''}
          >
            <option value="" disabled>
              Select branch
            </option>
            {branches.map((branch) => (
              <option key={String(branch.id)} value={String(branch.id)}>
                {String(branch.name)}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        Category
        <select name="category" required defaultValue={initialCategory}>
          <option value="" disabled>
            Select category
          </option>
          {categories.map((category) => (
            <option key={category} value={category}>
              {category.replace(/_/g, ' ')}
            </option>
          ))}
        </select>
      </label>
      <label>
        Amount
        <input
          name="amount"
          inputMode="decimal"
          placeholder="0.00"
          defaultValue={initialAmount}
          required
        />
      </label>
      <label>
        Date
        <input name="date" type="date" defaultValue={initialDate} required />
      </label>
      <label className="form-wide">
        Description
        <input
          name="description"
          required
          maxLength={500}
          defaultValue={String(expense?.description ?? '')}
        />
      </label>
    </FormFrame>
  );
}

export function RecipeForm({
  variants,
  ingredients,
  ...props
}: FormProps & { variants: WorkspaceRow[]; ingredients: WorkspaceRow[] }) {
  const form = useSubmit(props.onSaved);
  const [lines, setLines] = useState([0]);
  const [nextLine, setNextLine] = useState(1);
  const [variant, setVariant] = useState('');
  return (
    <FormFrame
      {...form}
      onCancel={props.onCancel}
      onSubmit={(event) =>
        void form.submit(event, (data) => {
          const chosen = variants.find((item) => variantLabel(item) === variant);
          if (!chosen) throw new Error('Choose an existing product variant from the list.');
          return workspaceRequest('management/recipes', 'POST', {
            variantId: chosen.id,
            items: lines.map((line) => ({
              ingredientId: data.get(`ingredient-${line}`),
              quantity: data.get(`quantity-${line}`),
            })),
          });
        })
      }
    >
      <label className="form-wide">
        Product variant
        <input
          list="recipe-variants"
          value={variant}
          onChange={(event) => setVariant(event.target.value)}
          required
        />
        <datalist id="recipe-variants">
          {variants.map((item) => (
            <option key={String(item.id)} value={variantLabel(item)} />
          ))}
        </datalist>
      </label>
      {lines.map((line) => (
        <div className="recipe-line form-wide" key={line}>
          <label>
            Ingredient
            <select name={`ingredient-${line}`} defaultValue="" required>
              <option value="" disabled>
                Select ingredient
              </option>
              {ingredients.map((item) => (
                <option key={String(item.id)} value={String(item.id)}>
                  {String(item.name)} ({String(item.unit_name)})
                </option>
              ))}
            </select>
          </label>
          <label>
            Quantity
            <input name={`quantity-${line}`} inputMode="decimal" required />
          </label>
          <button
            type="button"
            className="secondary"
            disabled={lines.length === 1}
            onClick={() => setLines(lines.filter((id) => id !== line))}
          >
            Remove
          </button>
        </div>
      ))}
      <button
        type="button"
        className="secondary"
        onClick={() => {
          setLines([...lines, nextLine]);
          setNextLine(nextLine + 1);
        }}
      >
        Add ingredient
      </button>
    </FormFrame>
  );
}

export function ProductForm(props: FormProps) {
  const form = useSubmit(props.onSaved);
  return (
    <FormFrame
      {...form}
      onCancel={props.onCancel}
      onSubmit={(event) =>
        void form.submit(event, (data) =>
          workspaceRequest('management/products', 'POST', {
            name: data.get('name'),
            code: data.get('code'),
            variantName: data.get('variantName'),
            categoryName: data.get('categoryName') || '',
            priceMinor: parseMinorUnits(String(data.get('price'))),
            kitchenPrintEnabled: data.get('kitchenPrintEnabled') === 'on',
          }),
        )
      }
    >
      <label>
        Product name
        <input name="name" required maxLength={191} />
      </label>
      <label>
        Code
        <input name="code" required pattern="[A-Za-z0-9_\-]{1,40}" />
      </label>
      <label>
        Variant
        <input name="variantName" defaultValue="Regular" required maxLength={191} />
      </label>
      <label>
        Category
        <input name="categoryName" maxLength={191} />
      </label>
      <label>
        Sale price
        <input name="price" inputMode="decimal" required />
      </label>
      <label className="form-checkbox">
        <input name="kitchenPrintEnabled" type="checkbox" />
        <span>Send to kitchen print</span>
      </label>
    </FormFrame>
  );
}
