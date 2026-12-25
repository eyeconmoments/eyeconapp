// What Google's Gemini does: takes a closer listen when LiveEar.cs heard words that aren't a known command, works out Lightroom's looser
// requests ("make these warmer", "get rid of the bad ones"), and culls. The first two send the recording of that
// phrase, culling sends small copies of the pictures. Needs the key saved from the
// Lightroom menu or the Premiere panel. Gemini can only choose from the commands below; anything else is dropped.
using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace EyeconVoice
{
    public static class Assistant
    {
        const string Model = "gemini-3.8-flash";
        const string QuickModel = "gemini-3.5-flash-lite";   // for hearing: the quickest there is
        public static string Server = "https://generativelanguage.googleapis.com";   // changed only by the tests
        static readonly HttpClient http = new HttpClient { Timeout = TimeSpan.FromSeconds(60) };

        static Assistant()
        {
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;
            ServicePointManager.DefaultConnectionLimit = 8;   // or quick phrases would queue up two at a time
        }

        public class Problem : Exception { public Problem(string message) : base(message) { } }

        static readonly string KeyFile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), @"EyeconVoiceEditor\gemini-key.txt");

        public static bool HasKey { get { return File.Exists(KeyFile); } }

        public static string Key()
        {
            string key = HasKey ? File.ReadAllText(KeyFile).Trim() : "";
            if (key.Length == 0) { throw new Problem("Add your Gemini key first: File, Plug-in Extras, Gemini key"); }
            return key;
        }

        // ---- hearing
        const string HearingRules =
            "You are the ears of a hands-free controller for photo and video editing software. The recording is one phrase from the person editing, who has a British accent. Almost always it is one of the commands listed. " +
            "Listen, then answer with:\n" +
            "- words: exactly what was said.\n" +
            "- kind: \"command\" if it is one of the commands, or another way of saying one (\"cull these images\" is \"cull these pictures\"). If the sound is close to a command and makes little sense as anything else, it is that command. " +
            "\"request\" if they ask for an edit that no single command does. \"other\" if they are talking to someone else or about something else, or it isn't speech.\n" +
            "- command: for \"command\", the command spelled exactly as in the list, with a repeated word as many times as it was said. Otherwise empty.";

        public class Hearing { public string Words, Kind, Command; }

        public static Hearing Listen(byte[] wav, string[] phrases)
        {
            var schema = Map("type", "object", "properties", Map(
                "words", Map("type", "string"),
                "kind", Map("type", "string", "enum", new[] { "command", "request", "other" }),
                "command", Map("type", "string")), "required", new[] { "words", "kind", "command" });
            var parts = new object[] { Map("text", "Commands:\n" + CommandList(phrases)), Sound(wav) };
            return ReadHearing(Ask(HearingRules, parts, schema, QuickModel, "minimal", 4, 1));
        }

        public static Hearing ReadHearing(string answer)
        {
            var reply = Read(answer);
            Func<string, string> field = name => reply.ContainsKey(name) ? Convert.ToString(reply[name]).Trim() : "";
            return new Hearing { Words = field("words"), Kind = field("kind"), Command = field("command") };
        }

        // Connecting takes as long as an answer does, so it is done while the person is still speaking.
        static DateTime lastContact;
        public static void GetReady()
        {
            if (!HasKey || (DateTime.Now - lastContact).TotalSeconds < 60) { return; }
            lastContact = DateTime.Now;
            Task.Run(() =>
            {
                try
                {
                    var hello = new HttpRequestMessage(HttpMethod.Get, Server + "/v1beta/models/" + QuickModel);
                    hello.Headers.Add("x-goog-api-key", Key());
                    http.SendAsync(hello).Result.Dispose();
                }
                catch (Exception) { }   // only a head start: the real question reports any problem
            });
        }

        static object Sound(byte[] wav) { return Map("inlineData", Map("mimeType", "audio/wav", "data", Convert.ToBase64String(wav))); }

        static string CommandList(string[] phrases)
        {
            return string.Join("\n", phrases.Select(p => p.Contains("*") ? p.Split('*')[0].Replace("|", ", ") + " (repeat the word for more)" : p).Where(p => !p.StartsWith("activate ")));
        }

        // ---- "make these a bit warmer" to ["quick edit", "temperature", "plus plus"]
        const string RequestRules =
            "You control Adobe Lightroom Classic for a wedding photographer who is speaking to you. Go by the recording: the text is only what a speech engine made of it. " +
            "Work out what they are trying to achieve, even if they say it loosely, and answer with the commands that do it, in order. Use only commands from the list, spelled exactly.\n" +
            "- To change a slider, say its name, then plus or minus once for each step: \"exposure\", \"plus plus\". A step is 0.1 of exposure, 200 kelvin of temperature and 5 of anything else. \"A bit\" is 2 or 3 steps, no amount is 3, \"a lot\" is 6 to 8. Never more than 10 in one command.\n" +
            "- Sliders normally change the picture in front. For several pictures (these, all of them), first \"select all\" if they mean every picture, then \"quick edit\".\n" +
            "- Warmer is temperature plus, cooler is temperature minus. Darker is exposure minus.\n" +
            "- \"cull these pictures\" sorts the good from the bad by itself. It covers getting rid of blurry pictures, closed eyes or duplicates.\n" +
            "- If it isn't a request about the pictures, or the commands can't do it, return no commands and say why in `say`, in at most eight words.";

        public static List<string> Commands(string request, byte[] wav, string[] phrases, Regex allowed)
        {
            var schema = Map("type", "object", "properties", Map(
                "commands", Map("type", "array", "items", Map("type", "string")),
                "say", Map("type", "string")), "required", new[] { "commands", "say" });
            var parts = new object[] { Map("text", "Commands:\n" + CommandList(phrases) + "\n\nHeard: " + request), Sound(wav) };
            return ReadCommands(AskEither(RequestRules, parts, schema), allowed);
        }

        public static List<string> ReadCommands(string answer, Regex allowed)
        {
            var reply = Read(answer);
            var commands = Items(reply, "commands").Select(c => Convert.ToString(c).Trim().ToLowerInvariant()).ToList();
            // All or nothing: half a request done is worse than none.
            if (commands.Count > 30 || commands.Any(c => !allowed.IsMatch(c) || c == "stop listening")) { throw new Problem("I couldn't turn that into edits"); }
            if (commands.Count == 0)
            {
                string say = Convert.ToString(reply.ContainsKey("say") ? reply["say"] : "");
                throw new Problem(say.Length > 0 ? say : "I couldn't turn that into edits");
            }
            return commands;
        }

        // ---- culling
        const string CullRules =
            "You are culling a wedding photographer's pictures, given in the order they were taken. Give every picture a verdict.\n" +
            "- reject: clearly unusable (main subject out of focus or badly shaken, main person's eyes shut or mid-blink, an accidental or test shot, exposure beyond saving), or a near-duplicate of a better picture in this set.\n" +
            "- pick: a strong picture to deliver: sharp, good expressions, a real moment, or the best of a group of near-duplicates.\n" +
            "- keep: usable but not special, or you aren't sure.\n" +
            "In a group of near-duplicates pick at most one or two and never reject them all. Blur, silhouettes and dark scenes that look deliberate are not faults, and closed eyes are fine in a kiss, a prayer or a laugh. " +
            "These are small copies, so don't reject for slight softness. Never reject the only picture of a moment unless it is unusable. When in doubt, keep.";

        // One verdict for each file, in order: 1 pick, 0 keep, -1 reject.
        public static int[] Cull(string[] files)
        {
            var parts = new List<object>();
            for (int i = 0; i < files.Length; i++)
            {
                parts.Add(Map("text", "Picture " + (i + 1)));
                parts.Add(Map("inlineData", Map("mimeType", "image/jpeg", "data", Convert.ToBase64String(File.ReadAllBytes(files[i])))));
            }
            var schema = Map("type", "object", "properties", Map("pictures", Map("type", "array", "items", Map(
                "type", "object", "properties", Map("number", Map("type", "integer"), "verdict", Map("type", "string", "enum", new[] { "pick", "keep", "reject" })),
                "required", new[] { "number", "verdict" }))), "required", new[] { "pictures" });
            return ReadVerdicts(Ask(CullRules, parts.ToArray(), schema, Model, "low", 60, 4), files.Length);
        }

        public static int[] ReadVerdicts(string answer, int count)
        {
            var verdicts = new int[count];   // a picture it forgot stays as it is
            foreach (var item in Items(Read(answer), "pictures").OfType<Dictionary<string, object>>())
            {
                if (!item.ContainsKey("number") || !item.ContainsKey("verdict")) { continue; }
                int number = Convert.ToInt32(item["number"]);
                if (number < 1 || number > count) { throw new Problem("Gemini mixed up the pictures"); }
                string verdict = Convert.ToString(item["verdict"]);
                verdicts[number - 1] = verdict == "pick" ? 1 : verdict == "reject" ? -1 : 0;
            }
            return verdicts;
        }

        // ---- talking to Gemini
        public static Dictionary<string, object> Map(params object[] pairs)
        {
            var map = new Dictionary<string, object>();
            for (int i = 0; i < pairs.Length; i += 2) { map[(string)pairs[i]] = pairs[i + 1]; }
            return map;
        }

        public static JavaScriptSerializer Json() { return new JavaScriptSerializer { MaxJsonLength = int.MaxValue }; }

        public static Dictionary<string, object> Read(string text)
        {
            try { return Json().Deserialize<Dictionary<string, object>>(text) ?? new Dictionary<string, object>(); }
            catch (ArgumentException) { throw new Problem("Gemini gave an unclear answer, please try again"); }
            catch (InvalidOperationException) { throw new Problem("Gemini gave an unclear answer, please try again"); }
        }

        static IEnumerable<object> Items(Dictionary<string, object> map, string name)
        {
            object list;
            return map.TryGetValue(name, out list) && list is IEnumerable && !(list is string) ? ((IEnumerable)list).Cast<object>() : new object[0];
        }

        // For when someone is waiting: the quicker model is asked too if the better one fails or is still quiet after
        // 2.5 seconds, and whichever answers first wins.
        static string AskEither(string rules, object[] parts, object schema)
        {
            var asked = new List<Task<string>> { Task.Run(() => Ask(rules, parts, schema, Model, "low", 9, 1)) };
            if (Task.WaitAny(asked.ToArray(), 2500) == 0 && asked[0].Status == TaskStatus.RanToCompletion) { return asked[0].Result; }
            asked.Add(Task.Run(() => Ask(rules, parts, schema, QuickModel, "low", 7, 1)));
            Exception problem = null;
            while (asked.Count > 0)
            {
                int done = Task.WaitAny(asked.ToArray());
                if (asked[done].Status == TaskStatus.RanToCompletion) { return asked[done].Result; }
                problem = asked[done].Exception.GetBaseException();
                asked.RemoveAt(done);
            }
            throw problem as Problem ?? new Problem("Google is too slow right now, please say it again");
        }

        static string Ask(string rules, object[] parts, object schema, string model, string thinking, int seconds, int attempts)
        {
            string key = Key();
            string body = Json().Serialize(Map(
                "systemInstruction", Map("parts", new[] { Map("text", rules) }),
                "contents", new[] { Map("role", "user", "parts", parts) },
                "generationConfig", Map("responseMimeType", "application/json", "responseJsonSchema", schema, "thinkingConfig", Map("thinkingLevel", thinking))));
            for (int attempt = 1; ; attempt++)
            {
                var request = new HttpRequestMessage(HttpMethod.Post, Server + "/v1beta/models/" + (attempt > 2 ? QuickModel : model) + ":generateContent");
                request.Headers.Add("x-goog-api-key", key);
                request.Headers.ExpectContinue = false;   // saves a trip there and back
                request.Content = new StringContent(body, Encoding.UTF8, "application/json");
                HttpResponseMessage response;
                string text;
                try
                {
                    using (var limit = new CancellationTokenSource(TimeSpan.FromSeconds(seconds))) { response = http.SendAsync(request, limit.Token).Result; }
                    text = response.Content.ReadAsStringAsync().Result;
                    lastContact = DateTime.Now;
                }
                catch (AggregateException) { throw new Problem("Could not reach Gemini. Check the internet"); }
                int status = (int)response.StatusCode;
                if ((status == 429 || status == 503) && attempt < attempts) { Task.Delay(attempt * 3000).Wait(); continue; }   // the last tries go to the other model
                if (status == 429) { throw new Problem("Gemini's limit is used up for now"); }
                if (status == 401 || status == 403 || (status == 400 && text.IndexOf("api key", StringComparison.OrdinalIgnoreCase) >= 0)) { throw new Problem("Gemini did not accept the key"); }
                if (status != 200) { throw new Problem("Gemini had a problem (" + status + ")"); }
                return Answer(text);
            }
        }

        static string Answer(string reply)
        {
            var candidate = Items(Read(reply), "candidates").OfType<Dictionary<string, object>>().FirstOrDefault();
            var content = candidate != null && candidate.ContainsKey("content") ? candidate["content"] as Dictionary<string, object> : null;
            if (content == null) { throw new Problem("Gemini would not answer that"); }
            return string.Concat(Items(content, "parts").OfType<Dictionary<string, object>>()
                .Where(p => p.ContainsKey("text") && !p.ContainsKey("thought")).Select(p => Convert.ToString(p["text"])));
        }
    }
}
