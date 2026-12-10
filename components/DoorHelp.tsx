import { DOOR_HELP } from "@/lib/dev-tasks-types";
import styles from "./DoorHelp.module.css";

/** Click-to-open explanation of 单向门 / 双向门 (a native disclosure: works by touch and keyboard, no hover needed). */
export default function DoorHelp() {
  return <details className={styles.root}>
    <summary>{DOOR_HELP.summary}</summary>
    <div className={styles.body} role="note">
      <p>{DOOR_HELP.intro}</p>
      <ul>
        <li>{DOOR_HELP.oneWay}</li>
        <li>{DOOR_HELP.twoWay}</li>
      </ul>
      <p>{DOOR_HELP.rules}</p>
    </div>
  </details>;
}
