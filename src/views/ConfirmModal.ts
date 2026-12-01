import { App, Modal, Setting } from 'obsidian';

/** Obsidian-styled confirmation dialog (replaces window.confirm). */
export class ConfirmModal extends Modal {
    private confirmed = false;

    constructor(
        app: App,
        private opts: { title: string; message: string; confirmText?: string; danger?: boolean },
        private onResult: (confirmed: boolean) => void
    ) {
        super(app);
    }

    static ask(app: App, opts: { title: string; message: string; confirmText?: string; danger?: boolean }): Promise<boolean> {
        return new Promise(resolve => new ConfirmModal(app, opts, resolve).open());
    }

    onOpen() {
        const { contentEl, titleEl } = this;
        this.modalEl.addClass('pb-confirm-modal');
        titleEl.setText(this.opts.title);
        for (const para of this.opts.message.split('\n\n')) contentEl.createEl('p', { text: para });
        new Setting(contentEl)
            .addButton(b => b.setButtonText('Cancel').onClick(() => this.close()))
            .addButton(b => {
                b.setButtonText(this.opts.confirmText ?? 'Confirm').onClick(() => {
                    this.confirmed = true;
                    this.close();
                });
                if (this.opts.danger) b.setWarning();
                else b.setCta();
            });
    }

    onClose() {
        this.contentEl.empty();
        this.onResult(this.confirmed);
    }
}
