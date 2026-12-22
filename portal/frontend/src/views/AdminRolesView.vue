<script setup lang="ts">
// 管理台 · 角色（issue #1237 切片 4；设计 `docs/design/mcp-platform.md` §6.4，契约 `docs/api/portal.md` §4.26）。
//
// 列表 / 新建 / 编辑 / 删除，CRUD 走 `stores/admin.ts` 里切片 1 就有的 roles 客户端（不重造第二份）。
// 两条硬口径：
//   ① 「管理员」的唯一真相是 `is_admin`（`roles.is_admin`），不是角色名 —— 界面标的是这个布尔。
//   ② 删除被拒的两种 409（`role_in_use` / `last_admin`）**要说人话**：错误码 → 本地化文案
//      （映射在 `stores/admin.ts` 的 `roleErrText`），不吞掉、不只显示一句「409」。
//   ③ 一人一角色：本页只教「角色可以在用户管理页分配」，不在这里做用户指派。
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import ModalShell from '../components/ModalShell.vue';
import { useAdminStore, type AdminRole } from '../stores/admin';

const { t } = useI18n();
const admin = useAdminStore();

const rows = computed(() => admin.roles);
const loading = computed(() => admin.rolesLoading);

interface RoleForm {
  name: string;
  display_name: string;
  description: string;
  is_admin: boolean;
}

const formOpen = ref(false);
const formMode = ref<'create' | 'edit'>('create');
const editingId = ref<string | null>(null);
const form = ref<RoleForm>({ name: '', display_name: '', description: '', is_admin: false });
const formErr = ref<string | null>(null);
const busy = ref(false);
const error = ref<string | null>(null);
const confirmDeleteId = ref<string | null>(null);

function openCreate(): void {
  formMode.value = 'create';
  editingId.value = null;
  form.value = { name: '', display_name: '', description: '', is_admin: false };
  formErr.value = null;
  formOpen.value = true;
}

function openEdit(row: AdminRole): void {
  formMode.value = 'edit';
  editingId.value = row.id;
  form.value = {
    name: row.name,
    display_name: row.display_name,
    description: row.description ?? '',
    is_admin: row.is_admin === true,
  };
  formErr.value = null;
  formOpen.value = true;
}

function closeForm(): void {
  formOpen.value = false;
  formErr.value = null;
}

async function submitForm(): Promise<void> {
  formErr.value = null;
  busy.value = true;
  try {
    const payload = {
      name: form.value.name.trim(),
      display_name: form.value.display_name.trim(),
      description: form.value.description.trim(),
      is_admin: form.value.is_admin === true,
    };
    const err = formMode.value === 'create'
      ? await admin.createRole(payload)
      : await admin.updateRole(editingId.value ?? '', payload);
    if (err) {
      formErr.value = err;
      return;
    }
    formOpen.value = false;
  } finally {
    busy.value = false;
  }
}

async function confirmDelete(row: AdminRole): Promise<void> {
  error.value = null;
  const err = await admin.deleteRole(row.id);
  confirmDeleteId.value = null;
  if (err) error.value = err;
}

onMounted(() => {
  void admin.loadRoles();
});
</script>

<template>
  <section data-test="admin-roles" class="grid gap-3">
    <header>
      <h2 class="text-lg font-medium">{{ t('admin.roles.title') }}</h2>
      <p class="mt-1 text-xs text-black/60">{{ t('admin.roles.intro') }}</p>
    </header>

    <div class="flex items-center gap-2">
      <button
        type="button"
        data-test="roles-create-open"
        class="rounded border border-black/15 px-2 py-1 text-xs hover:bg-black/5"
        @click="openCreate"
      >{{ t('admin.roles.createTitle') }}</button>
      <button
        type="button"
        data-test="roles-reload"
        class="rounded border border-black/15 px-2 py-1 text-xs hover:bg-black/5"
        @click="admin.loadRoles()"
      >{{ t('admin.roles.reload') }}</button>
    </div>

    <p v-if="loading" data-test="roles-loading" class="text-sm text-black/60" role="status">{{ t('admin.roles.loading') }}</p>
    <p v-if="error || admin.rolesErr" data-test="roles-error" class="syserr text-sm" role="alert">{{ error ?? admin.rolesErr }}</p>

    <table v-if="rows.length" data-test="roles-table" class="w-full border-collapse text-left text-sm">
      <thead>
        <tr class="text-xs text-black/55">
          <th class="py-1 pr-2">{{ t('admin.roles.colName') }}</th>
          <th class="py-1 pr-2">{{ t('admin.roles.colDisplayName') }}</th>
          <th class="py-1 pr-2">{{ t('admin.roles.colDescription') }}</th>
          <th class="py-1 pr-2">{{ t('admin.roles.colIsAdmin') }}</th>
          <th class="py-1 pr-2">{{ t('admin.roles.colUserCount') }}</th>
          <th class="py-1 pr-2">{{ t('admin.roles.colGrantCount') }}</th>
          <th class="py-1 pr-2">{{ t('admin.roles.colActions') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="row.id" data-test="role-row" :data-role-id="row.id" :data-role-name="row.name">
          <td class="py-1 pr-2 font-mono" data-test="role-name">{{ row.name }}</td>
          <td class="py-1 pr-2" data-test="role-display-name">{{ row.display_name }}</td>
          <td class="py-1 pr-2 text-xs text-black/70" data-test="role-description">{{ row.description ?? '' }}</td>
          <td class="py-1 pr-2 text-xs" data-test="role-is-admin">
            {{ row.is_admin ? t('admin.roles.isAdminYes') : t('admin.roles.isAdminNo') }}
          </td>
          <td class="py-1 pr-2 font-mono" data-test="role-user-count">{{ row.user_count ?? '—' }}</td>
          <td class="py-1 pr-2 font-mono" data-test="role-grant-count">{{ row.mcp_grant_count ?? '—' }}</td>
          <td class="py-1 pr-2">
            <div class="flex flex-wrap items-center gap-1">
              <button
                type="button"
                :data-test="'role-edit-' + row.id"
                class="rounded border border-black/15 px-2 py-0.5 text-xs hover:bg-black/5"
                @click="openEdit(row)"
              >{{ t('admin.roles.edit') }}</button>
              <button
                type="button"
                :data-test="'role-delete-' + row.id"
                class="rounded border border-red-300 px-2 py-0.5 text-xs text-red-700 hover:bg-red-50"
                @click="confirmDeleteId = row.id"
              >{{ t('admin.roles.del') }}</button>
            </div>
            <div
              v-if="confirmDeleteId === row.id"
              :data-test="'role-delete-confirm-' + row.id"
              class="mt-1 grid gap-1 rounded border border-red-300 bg-red-50 p-1.5 text-xs"
              role="dialog"
            >
              <span>{{ t('admin.roles.confirmDeleteHint', { name: row.name }) }}</span>
              <div class="flex gap-1">
                <button
                  type="button"
                  :data-test="'role-delete-confirm-yes-' + row.id"
                  class="rounded border border-red-400 bg-white px-2 py-0.5 text-red-700 hover:bg-red-100"
                  @click="confirmDelete(row)"
                >{{ t('admin.roles.confirmDelete') }}</button>
                <button
                  type="button"
                  :data-test="'role-delete-confirm-no-' + row.id"
                  class="rounded border border-black/15 bg-white px-2 py-0.5 hover:bg-black/5"
                  @click="confirmDeleteId = null"
                >{{ t('admin.roles.cancel') }}</button>
              </div>
            </div>
          </td>
        </tr>
      </tbody>
    </table>

    <p v-else-if="!loading && !admin.rolesErr" data-test="roles-empty" class="text-sm text-black/60">
      {{ t('admin.roles.empty') }}
    </p>

    <p data-test="roles-hint" class="text-xs text-black/55">{{ t('admin.roles.hintOneRole') }}</p>

    <ModalShell
      v-if="formOpen"
      :label="formMode === 'create' ? t('admin.roles.createTitle') : t('admin.roles.editTitle')"
      dialog-class="md:w-[28rem]"
      @close="closeForm"
    >
      <div data-test="role-form" class="grid gap-2 p-4 text-sm">
        <h3 class="text-base font-semibold">
          {{ formMode === 'create' ? t('admin.roles.createTitle') : t('admin.roles.editTitle') }}
        </h3>
        <p v-if="formErr" data-test="role-form-error" class="syserr text-sm" role="alert">{{ formErr }}</p>

        <label class="grid gap-0.5 text-xs">
          <span class="text-black/55">{{ t('admin.roles.formName') }}</span>
          <input v-model="form.name" data-test="role-form-name" class="rounded border border-black/15 px-2 py-1 font-mono">
        </label>
        <label class="grid gap-0.5 text-xs">
          <span class="text-black/55">{{ t('admin.roles.formDisplayName') }}</span>
          <input v-model="form.display_name" data-test="role-form-display-name" class="rounded border border-black/15 px-2 py-1">
        </label>
        <label class="grid gap-0.5 text-xs">
          <span class="text-black/55">{{ t('admin.roles.formDescription') }}</span>
          <textarea v-model="form.description" data-test="role-form-description" rows="2" class="rounded border border-black/15 px-2 py-1"></textarea>
        </label>
        <label class="flex items-center gap-2 text-xs">
          <input v-model="form.is_admin" data-test="role-form-is-admin" type="checkbox">
          <span>{{ t('admin.roles.formIsAdmin') }}</span>
        </label>
        <p class="text-xs text-black/50">{{ t('admin.roles.formIsAdminHint') }}</p>

        <div class="mt-1 flex justify-end gap-2">
          <button
            type="button"
            data-test="role-form-cancel"
            class="rounded border border-black/15 px-3 py-1 text-xs hover:bg-black/5"
            @click="closeForm"
          >{{ t('admin.roles.cancel') }}</button>
          <button
            type="button"
            data-test="role-form-submit"
            class="rounded bg-brand px-3 py-1 text-xs font-semibold text-white hover:bg-brand/90 disabled:opacity-50"
            :disabled="busy"
            @click="submitForm"
          >{{ t('admin.roles.save') }}</button>
        </div>
      </div>
    </ModalShell>
  </section>
</template>
