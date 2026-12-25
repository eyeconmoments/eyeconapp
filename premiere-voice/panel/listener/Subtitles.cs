// Captions at the bottom left of the screen: what was heard, then back to a small "Listening" sign that
// stays for as long as the microphone is on. Floats above everything, lets clicks through and never takes
// the keyboard.
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace EyeconVoice
{
    public static class Subtitles
    {
        public static readonly Color Hearing = Color.FromArgb(255, 214, 64);
        public static readonly Color Accepted = Color.FromArgb(90, 225, 120);
        public static readonly Color NotUnderstood = Color.FromArgb(255, 105, 95);

        const int StayMs = 3000;
        const int MaxLength = 90;
        static Box box;

        public static void Start()
        {
            var ready = new ManualResetEvent(false);
            var thread = new Thread(() =>
            {
                box = new Box();
                var handle = box.Handle;   // creates the window without showing it
                ready.Set();
                Application.Run();
            });
            thread.IsBackground = true;
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
            ready.WaitOne(5000);
        }

        public static void Show(string text, Color color)
        {
            if (box == null || string.IsNullOrEmpty(text)) { return; }
            if (text.Length > MaxLength) { text = "..." + text.Substring(text.Length - MaxLength); }
            box.BeginInvoke(new Action(() => box.Display(text, color)));
        }

        class Box : Form
        {
            [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
            [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);

            readonly Label label = new Label();
            readonly Font captionFont = new Font("Segoe UI", 18f);
            readonly Font signFont = new Font("Segoe UI", 11f);
            readonly System.Windows.Forms.Timer backToSign = new System.Windows.Forms.Timer();

            public Box()
            {
                FormBorderStyle = FormBorderStyle.None;
                ShowInTaskbar = false;
                StartPosition = FormStartPosition.Manual;
                BackColor = Color.FromArgb(20, 20, 20);
                Opacity = 0.88;
                label.AutoSize = true;
                label.Padding = new Padding(14, 8, 14, 8);
                Controls.Add(label);
                backToSign.Interval = StayMs;
                backToSign.Tick += (s, e) => { backToSign.Stop(); Place("\u25CF Listening", Accepted, signFont); };
            }

            protected override bool ShowWithoutActivation { get { return true; } }

            protected override CreateParams CreateParams
            {
                get
                {
                    var p = base.CreateParams;
                    p.ExStyle |= 0x08000000 | 0x80 | 0x20 | 0x8;   // no activate, tool window, click-through, topmost
                    return p;
                }
            }

            public void Display(string text, Color color)
            {
                Place(text, color, captionFont);
                backToSign.Stop();
                backToSign.Start();
            }

            void Place(string text, Color color, Font font)
            {
                label.Font = font;
                label.Text = text;
                label.ForeColor = color;
                var size = label.PreferredSize;
                // On whichever screen the app being used is on, just above the taskbar.
                var area = Screen.FromHandle(GetForegroundWindow()).WorkingArea;
                if (!Visible) { Show(); }
                // -1: above all other windows. 0x10: without taking focus.
                SetWindowPos(Handle, new IntPtr(-1), area.Left + 24, area.Bottom - size.Height - 24, size.Width, size.Height, 0x10);
            }
        }
    }
}
