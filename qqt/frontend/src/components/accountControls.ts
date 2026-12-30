import { Select } from "ant-design-vue";
import type { Switch, Table, TableProps } from "ant-design-vue";
import type { AccountRow, StarDayAccountDraft } from "@/types/account";

// Ant Design Vue 的通用声明同时覆盖多选、标签值和自定义开关值。
// 以下导出保留组件本身，只限定账号页面实际使用的模式和插槽。
type SingleSelect<Value extends string | number, Clearable extends boolean = false> = new () => {
  $props: Omit<InstanceType<typeof Select>["$props"], "value" | "onChange" | "mode" | "allowClear" | "labelInValue"> & {
    value?: Value | null;
    mode?: never;
    labelInValue?: false;
    onChange?: (value: Clearable extends true ? Value | undefined : Value) => void;
  } & (Clearable extends true ? { allowClear: true } : { allowClear?: false });
};

export const PhaseSelect = Select as SingleSelect<string>;
export const FamilySelect = Select as SingleSelect<string, true>;
export const ProductSelect = Select as SingleSelect<number>;

export type BooleanSwitch = new () => {
  $props: Omit<InstanceType<typeof Switch>["$props"], "checked" | "onChange" | "checkedValue" | "unCheckedValue"> & {
    checked: boolean;
    onChange?: (checked: boolean) => void;
  };
};

type DesktopRow = AccountRow<StarDayAccountDraft>;
type Cell = Parameters<NonNullable<InstanceType<typeof Table>["$slots"]["bodyCell"]>>[0];
export type AccountTable = new () => {
  $props: TableProps<DesktopRow>;
  $slots: {
    bodyCell?: (cell: Omit<Cell, "record"> & { record: DesktopRow }) => void;
  };
};
