// A line of text at the bottom left of the screen showing what was heard. It floats above everything,
// lets clicks through, never takes the keyboard, and fades away by itself.
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace EyeconVoice
{
    public static class Subtitles
    {
        public static readonly Color Good = Color.White;
        public static readonly Color Unsure = Color.FromArgb(255, 200, 90);
        public static readonly Color Quiet = Color.FromArgb(170, 170, 170);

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
            readonly System.Windows.Forms.Timer hide = new System.Windows.Forms.Timer();

            public Box()
            {
                FormBorderStyle = FormBorderStyle.None;
                ShowInTaskbar = false;
                StartPosition = FormStartPosition.Manual;
                BackColor = Color.FromArgb(20, 20, 20);
                Opacity = 0.88;
                label.AutoSize = true;
                label.Font = new Font("Segoe UI", 18f);
                label.Padding = new Padding(14, 8, 14, 8);
                Controls.Add(label);
                hide.Interval = StayMs;
                hide.Tick += (s, e) => { hide.Stop(); Hide(); };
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
                label.Text = text;
                label.ForeColor = color;
                var size = label.PreferredSize;
                // On whichever screen the app being used is on, just above the taskbar.
                var area = Screen.FromHandle(GetForegroundWindow()).WorkingArea;
                if (!Visible) { Show(); }
                // -1: above all other windows. 0x10: without taking focus.
                SetWindowPos(Handle, new IntPtr(-1), area.Left + 24, area.Bottom - size.Height - 24, size.Width, size.Height, 0x10);
                hide.Stop();
                hide.Start();
            }
        }
    }
}
