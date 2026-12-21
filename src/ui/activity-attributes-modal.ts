import { App, Modal, Notice } from "obsidian";

import {
  type ActivityAttributeField,
  type ActivityValues,
  getInitialActivityValues,
  hasActivityFormChanges,
  parseActivityValues,
} from "../shared/activity";

import { askForConfirmation } from "./confirmation-modal";

type ActivityAttributeSection = {
  title?: string;
  fields: ActivityAttributeField[];
  initialValues?: ActivityValues;
  fieldOptions?: Record<string, string[]>;
};

type ActivityForm = {
  title: string;
  sections: ActivityAttributeSection[];
  switchTime?: { initialValue: string; validate: (value: string) => void };
  submitLabel?: string;
};

type ActivityFormResult = { values: ActivityValues[]; time?: string };
type FieldInputs = Map<string, HTMLInputElement | HTMLTextAreaElement>;

function readInputs(inputs: FieldInputs) {
  return Object.fromEntries(
    [...inputs].map(([key, input]) => [key, input.value]),
  );
}

class ActivityAttributesModal extends Modal {
  private settled = false;
  private confirmingDiscard = false;
  private readonly sections: {
    fields: ActivityAttributeField[];
    inputs: FieldInputs;
    initialValues: Record<string, string>;
  }[] = [];
  private timeInput?: HTMLInputElement;
  private readonly preventOutsideDismiss = (event: Event) => {
    if (event.target instanceof Node && !this.modalEl.contains(event.target)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };

  constructor(
    app: App,
    private readonly props: ActivityForm,
    private readonly resolve: (result?: ActivityFormResult) => void,
  ) {
    super(app);
    // Capture backdrop events before Obsidian's dismissal handlers receive them.
    for (const type of [
      "pointerdown",
      "mousedown",
      "mouseup",
      "click",
      "touchstart",
      "touchend",
    ]) {
      this.containerEl.addEventListener(type, this.preventOutsideDismiss, true);
    }
  }

  onOpen() {
    const { contentEl } = this;
    const { title, sections, switchTime, submitLabel = "Save" } = this.props;

    contentEl.empty();
    contentEl.addClass("day-planner-activity-attributes-modal");
    contentEl.createEl("h2", { text: title });

    const fieldsEl = contentEl.createDiv({
      cls: "day-planner-activity-attributes-modal__fields",
    });

    if (switchTime) {
      const row = fieldsEl.createDiv({
        cls: "day-planner-activity-attributes-modal__row",
      });
      const inputId = "day-planner-activity-switch-time";
      row.createEl("label", {
        text: "Switch time",
        cls: "day-planner-activity-attributes-modal__label",
        attr: { for: inputId },
      });
      this.timeInput = row.createEl("input", {
        type: "datetime-local",
        cls: "day-planner-activity-attributes-modal__input",
        attr: { id: inputId, step: "1", required: "" },
      });
      this.timeInput.value = switchTime.initialValue;
      this.timeInput.defaultValue = this.timeInput.value;
    }

    sections.forEach((section, index) => {
      this.renderSection(fieldsEl, section, index);
    });

    const actions = contentEl.createDiv({
      cls: "day-planner-activity-attributes-modal__actions",
    });
    actions
      .createEl("button", { text: "Cancel" })
      .addEventListener("click", () => this.cancel());
    actions
      .createEl("button", { text: submitLabel, cls: "mod-cta" })
      .addEventListener("click", () => this.submit());

    const firstInput = this.sections[0]?.inputs.values().next().value;
    (this.timeInput ?? firstInput)?.focus();
  }

  private renderSection(
    fieldsEl: HTMLElement,
    { title, fields, initialValues, fieldOptions }: ActivityAttributeSection,
    sectionIndex: number,
  ) {
    if (title) {
      fieldsEl = fieldsEl.createDiv({
        cls: "day-planner-activity-attributes-modal__fields",
      });
      fieldsEl.createEl("h3", { text: title });
    }
    const inputs: FieldInputs = new Map();
    const initialInputs = getInitialActivityValues(fields, initialValues);

    fields.forEach((field, index) => {
      const row = fieldsEl.createDiv({
        cls: "day-planner-activity-attributes-modal__row",
      });

      const inputId = `day-planner-activity-attribute-${sectionIndex}-${index}`;
      const label = row.createEl("label", {
        text: field.label,
        cls: "day-planner-activity-attributes-modal__label",
        attr: { for: inputId },
      });

      if (field.required) {
        label.createSpan({
          text: " *",
          cls: "day-planner-activity-attributes-modal__required",
          attr: { "aria-hidden": "true" },
        });
      }

      const input =
        field.type === "textarea"
          ? row.createEl("textarea", {
              attr: { id: inputId, rows: "6", cols: "60" },
            })
          : row.createEl("input", {
              type: field.type === "number" ? "number" : "text",
              attr: { id: inputId },
            });

      input.name = field.key;
      input.required = field.required ?? false;
      input.addClass("day-planner-activity-attributes-modal__input");

      if (
        field.type === "text" &&
        input instanceof HTMLInputElement &&
        fieldOptions?.[field.key]?.length
      ) {
        const listId = `${inputId}-options`;
        const datalist = row.createEl("datalist");
        datalist.id = listId;
        fieldOptions[field.key].forEach((resourceName) => {
          datalist.createEl("option", { attr: { value: resourceName } });
        });
        input.setAttr("list", listId);
      }

      if (field.type === "number" && input instanceof HTMLInputElement) {
        if (typeof field.min === "number") {
          input.min = String(field.min);
        }
        if (typeof field.max === "number") {
          input.max = String(field.max);
        }
        input.step = "1";
      }

      input.value = initialInputs[field.key];

      inputs.set(field.key, input);
    });

    this.sections.push({ fields, inputs, initialValues: readInputs(inputs) });
  }

  onClose() {
    for (const type of [
      "pointerdown",
      "mousedown",
      "mouseup",
      "click",
      "touchstart",
      "touchend",
    ]) {
      this.containerEl.removeEventListener(
        type,
        this.preventOutsideDismiss,
        true,
      );
    }
    if (!this.settled) {
      this.settled = true;
      this.resolve();
    }
    this.contentEl.empty();
  }

  close() {
    void this.cancel();
  }

  private async cancel() {
    if (this.settled || this.confirmingDiscard) return;
    const hasChanges =
      (this.timeInput &&
        this.timeInput.value !== this.timeInput.defaultValue) ||
      this.sections.some(({ inputs, initialValues }) =>
        hasActivityFormChanges(initialValues, readInputs(inputs)),
      );
    if (hasChanges) {
      this.confirmingDiscard = true;
      try {
        const discard = await askForConfirmation({
          app: this.app,
          title: "Discard changes?",
          text: "Your unsaved activity details will be lost.",
          cta: "Discard changes",
        });
        if (!discard || this.settled) return;
      } finally {
        this.confirmingDiscard = false;
      }
    }
    super.close();
  }

  private submit() {
    if (this.settled || this.confirmingDiscard) return;
    let values: ActivityValues[];
    const time = this.timeInput?.value;
    try {
      if (time !== undefined) this.props.switchTime?.validate(time);
      values = this.sections.map(({ fields, inputs }) =>
        parseActivityValues(fields, readInputs(inputs)),
      );
    } catch (error) {
      new Notice(
        error instanceof Error ? error.message : "Invalid activity details",
      );
      return;
    }

    this.settled = true;
    this.resolve({ values, time });
    super.close();
  }
}

export function askForActivityForm(
  app: App,
  props: ActivityForm,
): Promise<ActivityFormResult | undefined> {
  return new Promise((resolve) => {
    new ActivityAttributesModal(app, props, resolve).open();
  });
}

export async function askForActivityAttributes(
  app: App,
  { title, ...section }: ActivityAttributeSection & { title: string },
): Promise<ActivityValues | undefined> {
  const result = await askForActivityForm(app, { title, sections: [section] });
  return result?.values[0];
}
