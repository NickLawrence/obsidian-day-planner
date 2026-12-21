import { Notice, type App } from "obsidian";

import { clockFormat } from "../constants";
import { getActivityNameFromUser } from "../create-update-handler";
import type { LocalTask } from "../task-types";
import {
  askForActivityAttributes,
  askForActivityForm,
} from "../ui/activity-attributes-modal";
import { askForConfirmation } from "../ui/confirmation-modal";
import { SingleSuggestModal } from "../ui/SingleSuggestModal";
import {
  activityNotesField,
  getActivityAttributeFields,
  getActivityDisplayLabel,
  getActivityLabel,
  qualityRatingField,
} from "../util/activity-definitions";
import {
  getActivityAtLogLocation,
  getActivityLogEntries,
} from "../util/activity-log-location";
import { getActivityFieldOptions } from "../util/activity-resources";
import type { ActivitySelection } from "../util/activity-suggestions";
import { parseActivityTimestamp } from "../util/activity-time";
import {
  createActivityRecord,
  finishActivityRecord,
  getOpenActivityLog,
  getActivityFinishFields,
  type ActivityValues,
} from "../util/activity-workflow";
import {
  appendNoteToActivity,
  cancelActivityLogEntry,
  propsSchema,
  updateActivityDetails,
  updateActivityLogEntry,
  type Activity,
  type Props,
} from "../util/props";
import { withNotice } from "../util/with-notice";

import type { PlannerData } from "./planner-data";

type ActivityBlock = LocalTask & { clockActivity?: Activity };
type OpenActivityBlock = ActivityBlock & { clockActivity: Activity };

function finishSection(
  activityName: string,
  label = getActivityLabel(activityName),
) {
  return {
    title: `Finish ${label}`,
    fields: getActivityFinishFields(activityName),
  };
}

const switchTimeFormat = "YYYY-MM-DDTHH:mm:ss";

/** UI actions operate on a selected weekly-file row and log row. */
export class ActivityEditor {
  constructor(
    private readonly app: App,
    private readonly plannerData: PlannerData,
    private readonly getAllActivities = () => plannerData.getAllActivities(),
  ) {}

  startActivity = withNotice(async () => {
    const selection = await this.chooseNextActivity();
    if (selection) await this.startActivityWithSelection(selection);
  });

  startActivityWithSelection = async (selection: ActivitySelection) => {
    if (!selection.activityName) return { started: false };
    const name = selection.activityName.trim();
    if (!name) {
      new Notice("Activity name cannot be empty");
      return { started: false };
    }
    const section = this.startSection(name, selection.initialValues);
    const values = section.fields.length
      ? await askForActivityAttributes(this.app, section)
      : {};
    if (!values) return { started: false };

    await this.plannerData.addActivity(createActivityRecord(name, values));
    new Notice(`Started activity "${name}"`);
    return { started: true };
  };

  switchActivity = withNotice(async () => {
    const selection = await this.chooseNextActivity();
    if (!selection) return;
    const name = selection.activityName.trim();
    if (!name) throw new Error("Activity name cannot be empty");

    const block = await this.chooseOpenActivity("Choose activity to clock out");
    if (!block) return;
    const current = block.clockActivity;
    const finish = finishSection(
      current.activity,
      getActivityDisplayLabel(current.activity, current),
    );
    const start = this.startSection(name, selection.initialValues);
    const form = await askForActivityForm(this.app, {
      title: "Switch activity",
      submitLabel: "Switch activity",
      switchTime: {
        initialValue: window.moment().format(switchTimeFormat),
        validate: (value) => {
          const time = parseActivityTimestamp(value);
          const localTime = value.replace(/\.0+$/, "");
          const withSeconds =
            localTime.length === 16 ? `${localTime}:00` : localTime;
          if (!time.isValid() || time.format(switchTimeFormat) !== withSeconds)
            throw new Error("Enter a valid switch time.");
          if (time.isBefore(block.startTime))
            throw new Error(
              "Switch time must be at or after the current activity started.",
            );
          if (time.isAfter(window.moment()))
            throw new Error("Switch time cannot be in the future.");
        },
      },
      sections: [finish, start],
    });
    if (!form?.time) return;

    const timestamp = parseActivityTimestamp(form.time).format(clockFormat);
    const [finishValues, startValues] = form.values;
    await this.finishClock(
      block,
      finishValues,
      timestamp,
      createActivityRecord(name, startValues, timestamp),
    );
    new Notice(`Switched to activity "${name}"`);
  });

  addNoteToClockActivity = withNotice(async (block: ActivityBlock) => {
    const values = await askForActivityAttributes(this.app, {
      title: "Add note to activity",
      fields: [activityNotesField],
    });
    if (typeof values?.notes !== "string" || !values.notes.trim()) return;
    await this.updateSelectedActivity(block, (props, index) =>
      appendNoteToActivity(props, index, values.notes as string),
    );
  });

  changeClockActivityStartTime = withNotice(async (block: ActivityBlock) => {
    await this.changeLogTime(block, "start");
  });

  changeClockActivityEndTime = withNotice(async (block: ActivityBlock) => {
    await this.changeLogTime(block, "end");
  });

  changeClockActivityRating = withNotice(async (block: ActivityBlock) => {
    const values = await askForActivityAttributes(this.app, {
      title: "Change rating",
      fields: [qualityRatingField],
      initialValues: { quality: block.clockActivity?.quality },
    });
    if (typeof values?.quality !== "number") return;
    await this.updateSelectedActivity(block, (props, index) =>
      updateActivityDetails(props, index, { quality: values.quality }),
    );
  });

  finishActivity = withNotice(async (block: ActivityBlock) => {
    if (!block.clockActivity)
      throw new Error("Select an activity from the weekly files");
    const values = await askForActivityAttributes(
      this.app,
      finishSection(block.clockActivity.activity),
    );
    if (!values) return;
    await this.finishClock(block, values, window.moment().format(clockFormat));
  });

  cancelActivity = withNotice(async (block: ActivityBlock) => {
    if (
      !(await askForConfirmation({
        app: this.app,
        title: "Cancel clock",
        text: "Are you sure you want to cancel this clock?",
        cta: "Cancel clock",
      }))
    )
      return;
    await this.updateSelectedActivity(block, (props, index, logIndex) =>
      cancelActivityLogEntry(props, index, logIndex),
    );
  });

  finishSelectedOpenActivity = withNotice(async () => {
    const block = await this.chooseOpenActivity("Finish activity");
    if (block) await this.finishActivity(block);
  });

  cancelSelectedOpenActivity = withNotice(async () => {
    const block = await this.chooseOpenActivity("Cancel activity");
    if (block) await this.cancelActivity(block);
  });

  addNoteToSelectedOpenActivity = withNotice(async () => {
    const block = await this.chooseOpenActivity("Add note to activity");
    if (block) await this.addNoteToClockActivity(block);
  });

  private chooseNextActivity() {
    return getActivityNameFromUser(this.app, this.getAllActivities());
  }

  private startSection(activityName: string, initialValues?: ActivityValues) {
    const fields = getActivityAttributeFields(activityName, "start");
    return {
      title: `Start ${getActivityLabel(activityName)}`,
      fields,
      initialValues,
      fieldOptions: fields.length
        ? getActivityFieldOptions(
            this.app,
            activityName,
            fields,
            this.getAllActivities(),
          )
        : undefined,
    };
  }

  private async finishClock(
    block: ActivityBlock,
    values: ActivityValues,
    timestamp: string,
    next?: Activity,
  ) {
    await this.updateSelectedActivity(block, (props, index, logIndex) => {
      const activities = props.activities!;
      const finished = finishActivityRecord(
        activities[index],
        values,
        timestamp,
        activities[index].log![logIndex].start,
      );
      const updated = activities.with(index, finished);
      return { ...props, activities: next ? [...updated, next] : updated };
    });
  }

  private async changeLogTime(block: ActivityBlock, key: "start" | "end") {
    const selected = block.clockActivity?.log?.[0];
    if (!selected) throw new Error("Cannot find selected activity log entry");
    const label = key === "start" ? "Start time" : "End time";
    const values = await askForActivityAttributes(this.app, {
      title: `Change ${label.toLowerCase()}`,
      fields: [{ key, label, type: "text", required: true }],
      initialValues: { [key]: selected[key] },
    });
    const value = values?.[key];
    if (typeof value !== "string") return;
    if (!window.moment(value, window.moment.ISO_8601, true).isValid())
      throw new Error(`${label} must be a valid timestamp`);
    await this.updateSelectedActivity(block, (props, index, logIndex) =>
      updateActivityLogEntry(props, index, logIndex, { [key]: value }),
    );
  }

  private async updateSelectedActivity(
    block: ActivityBlock,
    update: (
      props: Props,
      activityIndex: number,
      logEntryIndex: number,
    ) => Props,
  ) {
    const location = block.activityLocation;
    const activity = block.clockActivity;
    const log = activity?.log?.[0];
    if (!location || !activity || !log)
      throw new Error("Select an activity from the weekly files");
    await this.plannerData.updateActivities(location.path, (activities) => {
      getActivityAtLogLocation(activities, location, {
        activity: activity.activity,
        log,
      });
      return (
        propsSchema.parse(
          update(
            { activities },
            location.activityIndex,
            location.logEntryIndex,
          ),
        ).activities ?? []
      );
    });
  }

  private async chooseOpenActivity(
    title: string,
  ): Promise<OpenActivityBlock | undefined> {
    await this.plannerData.loadActivities();
    const suggestions = this.plannerData
      .getActivitiesWithLocations()
      .flatMap(({ path, activity, activityIndex }) =>
        getActivityLogEntries(path, [activity])
          .filter(({ activity, log }) => getOpenActivityLog(activity) === log)
          .map(({ log, activityLocation }) => {
            const text = `${getActivityDisplayLabel(activity.activity, activity)} — ${log.start} (${path}, activity ${activityIndex + 1}, log ${activityLocation.logEntryIndex + 1})`;
            return {
              text,
              block: {
                id: text,
                text,
                symbol: "-",
                status: " ",
                startTime: window.moment(log.start),
                durationMinutes: 0,
                clockActivity: { ...activity, log: [log] },
                activityLocation: { ...activityLocation, activityIndex },
              } satisfies OpenActivityBlock,
            };
          }),
      );
    if (!suggestions.length) throw new Error("There is no open clock");
    if (suggestions.length === 1) return suggestions[0].block;
    return new Promise((resolve) => {
      new SingleSuggestModal({
        app: this.app,
        getDescriptionText: () => title,
        getSuggestions: (query) =>
          suggestions.filter(({ text }) =>
            text.toLowerCase().includes(query.trim().toLowerCase()),
          ),
        onChooseSuggestion: ({ block }) => resolve(block),
        onClose: () => resolve(undefined),
      }).open();
    });
  }
}
