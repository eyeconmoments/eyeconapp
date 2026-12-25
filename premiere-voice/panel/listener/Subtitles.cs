// What floats over the screen: a start/stop button that stays on top, and above it a caption of what was heard.
// Neither ever takes the keyboard away from Lightroom or Premiere. Drag the button to move it.
using System;
using System.Drawing;
using System.IO;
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
        public static readonly Color Off = Color.FromArgb(190, 190, 190);

        // Called on a background thread when the button is clicked.
        public static Action Clicked;

        const int CaptionMs = 3000;
        const int MaxLength = 90;
        static readonly string PlaceFile = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"EyeconVoice\button.txt");
        static Floating button;
        static Floating caption;

        public static void Start()
        {
            var ready = new ManualResetEvent(false);
            var thread = new Thread(() =>
            {
                caption = new Floating(18f, true);
                button = new Floating(12f, false);
                IntPtr a = caption.Handle, b = button.Handle;   // creates the windows without showing them
                button.Location = SavedPlace();
                MakeDraggable();
                var hide = new System.Windows.Forms.Timer { Interval = CaptionMs };
                hide.Tick += (s, e) => { hide.Stop(); caption.Hide(); };
                caption.Refreshed = ms => { hide.Stop(); hide.Interval = ms; hide.Start(); };
                ready.Set();
                Application.Run();
            });
            thread.IsBackground = true;
            thread.SetApartmentState(ApartmentState.STA);
            thread.Start();
            ready.WaitOne(5000);
        }

        public static void Button(string text, Color color)
        {
            if (button == null) { return; }
            button.BeginInvoke(new Action(() =>
            {
                var size = button.Fill(text, color);
                button.PutAt(button.Location, size);
            }));
        }

        public static void Show(string text, Color color) { Show(text, color, CaptionMs); }

        public static void Show(string text, Color color, int ms)
        {
            if (caption == null || string.IsNullOrEmpty(text)) { return; }
            if (text.Length > MaxLength) { text = "..." + text.Substring(text.Length - MaxLength); }
            caption.BeginInvoke(new Action(() =>
            {
                var size = caption.Fill(text, color);
                var area = Screen.FromControl(button).WorkingArea;
                int x = Math.Max(area.Left, Math.Min(button.Left, area.Right - size.Width));
                int y = button.Top - size.Height - 6;
                if (y < area.Top) { y = button.Bottom + 6; }   // button dragged to the top: caption goes under it
                caption.PutAt(new Point(x, y), size);
                caption.Refreshed(ms);
            }));
        }

        static Point SavedPlace()
        {
            var area = Screen.PrimaryScreen.WorkingArea;
            var place = new Point(area.Left + 24, area.Bottom - 64);
            try
            {
                var parts = File.ReadAllText(PlaceFile).Split(',');
                var saved = new Point(int.Parse(parts[0]), int.Parse(parts[1]));
                foreach (var screen in Screen.AllScreens)
                {
                    if (screen.WorkingArea.Contains(new Rectangle(saved, new Size(40, 30)))) { place = saved; }
                }
            }
            catch (Exception e) { if (!(e is IOException || e is UnauthorizedAccessException || e is FormatException || e is IndexOutOfRangeException)) { throw; } }
            return place;
        }

        static void MakeDraggable()
        {
            var from = Point.Empty;
            bool down = false, moved = false;
            var face = button.Face;
            face.Cursor = Cursors.Hand;
            face.MouseDown += (s, e) => { down = e.Button == MouseButtons.Left; moved = false; from = e.Location; };
            face.MouseMove += (s, e) =>
            {
                if (!down) { return; }
                int dx = e.X - from.X, dy = e.Y - from.Y;
                if (!moved && Math.Abs(dx) + Math.Abs(dy) < 6) { return; }
                moved = true;
                button.Location = new Point(button.Left + dx, button.Top + dy);
            };
            face.MouseUp += (s, e) =>
            {
                if (!down) { return; }
                down = false;
                if (!moved)
                {
                    if (Clicked != null) { ThreadPool.QueueUserWorkItem(_ => Clicked()); }
                    return;
                }
                try
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(PlaceFile));
                    File.WriteAllText(PlaceFile, button.Left + "," + button.Top);
                }
                catch (IOException) { }   // only means it starts in the usual place next time
            };
        }

        class Floating : Form
        {
            [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);

            public readonly Label Face = new Label();
            public Action<int> Refreshed;
            readonly bool clickThrough;

            public Floating(float fontSize, bool clickThrough)
            {
                this.clickThrough = clickThrough;
                FormBorderStyle = FormBorderStyle.None;
                ShowInTaskbar = false;
                StartPosition = FormStartPosition.Manual;
                BackColor = Color.FromArgb(20, 20, 20);
                Opacity = 0.9;
                Face.AutoSize = true;
                Face.Font = new Font("Segoe UI", fontSize);
                Face.Padding = new Padding(12, 7, 12, 7);
                Controls.Add(Face);
            }

            protected override bool ShowWithoutActivation { get { return true; } }

            protected override CreateParams CreateParams
            {
                get
                {
                    var p = base.CreateParams;
                    p.ExStyle |= 0x08000000 | 0x80 | 0x8;   // no activate, tool window, topmost
                    if (clickThrough) { p.ExStyle |= 0x20; }
                    return p;
                }
            }

            public Size Fill(string text, Color color)
            {
                Face.Text = text;
                Face.ForeColor = color;
                return Face.PreferredSize;
            }

            public void PutAt(Point place, Size size)
            {
                if (!Visible) { Show(); }
                // -1: above all other windows. 0x10: without taking focus.
                SetWindowPos(Handle, new IntPtr(-1), place.X, place.Y, size.Width, size.Height, 0x10);
            }
        }
    }
}
