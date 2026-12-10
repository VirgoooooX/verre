use serde_json::Value;
use verre_proto::{Question, QuestionChoice};

pub(super) enum Route {
    Select {
        lines: Vec<String>,
        custom: String,
        follow_up: String,
    },
    Multiple,
}

pub(super) fn match_question(
    id: &str,
    method: &str,
    title: &str,
    record: &Value,
    args: &Value,
) -> Option<(Question, Route)> {
    for question in args["questions"].as_array()? {
        let Some(text) = question["question"].as_str() else {
            continue;
        };
        let header = question["header"]
            .as_str()
            .filter(|header| !header.is_empty());
        let heading = match header {
            Some(header) => format!("[{header}] {text}"),
            None => text.to_owned(),
        };
        if !title.starts_with(&heading) {
            continue;
        }
        let choices: Vec<_> = question["options"]
            .as_array()?
            .iter()
            .map(|choice| {
                Some(QuestionChoice {
                    label: choice["label"].as_str()?.into(),
                    description: Some(choice["description"].as_str()?.into()),
                    preview: choice["preview"]
                        .as_str()
                        .filter(|text| !text.is_empty())
                        .map(str::to_owned),
                })
            })
            .collect::<Option<_>>()?;
        let lines: Vec<_> = choices
            .iter()
            .enumerate()
            .map(|(index, choice)| {
                format!(
                    "{}. {} — {}",
                    index + 1,
                    choice.label,
                    choice.description.as_deref().unwrap_or_default()
                )
            })
            .collect();
        let follow_up = format!("{heading}\n\n{}\n\n", lines.join("\n"));
        let multi = question["multiSelect"] == true;
        let route = match (method, multi) {
            ("select", false) => {
                let Some(options) = record["options"].as_array() else {
                    continue;
                };
                if options.len() != lines.len() + 1
                    || !options
                        .iter()
                        .zip(&lines)
                        .all(|(native, line)| native.as_str() == Some(line))
                    || (title != heading && !title[heading.len()..].starts_with("\n\n--- "))
                {
                    continue;
                }
                let Some(custom) = options.last().and_then(Value::as_str) else {
                    continue;
                };
                Route::Select {
                    lines,
                    custom: custom.into(),
                    follow_up,
                }
            }
            ("input", true) if title.starts_with(&follow_up) => Route::Multiple,
            _ => continue,
        };
        return Some((
            Question {
                id: id.into(),
                header: header.map(str::to_owned),
                text: text.into(),
                choices,
                multi_select: multi,
                allow_free_text: true,
                required: !multi,
            },
            route,
        ));
    }
    None
}

pub(super) fn multiple_answer(question: &Question, answers: &[String]) -> String {
    let mut indices = Vec::new();
    let mut custom = Vec::new();
    for answer in answers {
        if let Some(index) = question
            .choices
            .iter()
            .position(|choice| choice.label == *answer)
        {
            indices.push((index + 1).to_string());
        } else {
            custom.push(answer.as_str());
        }
    }
    let selected = indices.join(",");
    if custom.is_empty() {
        selected
    } else {
        format!("{selected}; {}", custom.join("\n"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn recognizes_the_native_choice_and_input_dialogs_for_the_current_question() {
        let mut tool = json!({"questions": [{
            "header": "Image",
            "question": "Which image?",
            "options": [
                {"label": "Paste a path", "description": "Use an absolute path"},
                {"label": "Search", "description": "Search recent files"}
            ]
        }]});
        let options = json!({"options": [
            "1. Paste a path — Use an absolute path",
            "2. Search — Search recent files",
            "3. Type something."
        ]});
        let (question, route) =
            match_question("1", "select", "[Image] Which image?", &options, &tool).unwrap();
        assert!(question.allow_free_text);
        assert_eq!(question.choices.len(), 2);
        assert_eq!(question.choices[0].label, "Paste a path");
        let Route::Select {
            custom, follow_up, ..
        } = route
        else {
            panic!("expected the two-stage select route");
        };
        assert_eq!(custom, "3. Type something.");
        assert_eq!(follow_up, "[Image] Which image?\n\n1. Paste a path — Use an absolute path\n2. Search — Search recent files\n\n");
        assert!(match_question("1", "select", "An unrelated question", &options, &tool).is_none());

        tool["questions"][0]["multiSelect"] = json!(true);
        let (question, route) = match_question(
            "2",
            "input",
            &(follow_up + "Enter the numbers"),
            &json!({}),
            &tool,
        )
        .unwrap();
        assert!(matches!(route, Route::Multiple));
        assert_eq!(
            multiple_answer(
                &question,
                &["Search".into(), "C:\\Example; image.png".into()]
            ),
            "2; C:\\Example; image.png"
        );
        assert_eq!(multiple_answer(&question, &["1".into()]), "; 1");
    }
}
