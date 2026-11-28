/** Keyboard shortcuts as the settings store them. */
export type ShortcutCommand =
  | 'app.openAssistant'
  | 'app.openNotes'
  | 'app.openLiterature'
  | 'app.openExperiments'
  | 'app.openCode'
  | 'app.focusSearch'
  | 'app.newConversation'
  | 'editor.bold'
  | 'editor.italic'
  | 'editor.save'
  | 'editor.find'
  | 'assistant.send'
  | 'assistant.stop'
  | 'recommendations.next'
  | 'recommendations.previous';

export type ShortcutBinding = {
  command: ShortcutCommand;
  keys: string;
  enabled: boolean;
};

export type ShortcutSettings = { bindings: ShortcutBinding[] };
