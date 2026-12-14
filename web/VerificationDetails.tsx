import type {
  VerificationAssessment, VerificationAssessmentItem, VerificationContract, VerificationEvidenceRef,
  VerificationReportRecord, VerificationReviewRecord, VerificationVerdict,
} from '../shared/verification';
import './verification-details.css';

/** Labels must come from materials already authorized for this viewer. No raw reference is rendered. */
export interface VerificationEvidenceLabel { reference: VerificationEvidenceRef; label: string }
export interface VerificationDetailsProps {
  contract?: VerificationContract;
  report?: VerificationReportRecord;
  review?: VerificationReviewRecord;
  authorName?: string;
  reviewerName?: string;
  evidenceLabels?: readonly VerificationEvidenceLabel[];
}

const verdicts:Record<VerificationVerdict,string>={met:'符合',not_met:'不符合',unknown:'待核实'};
const outcomes={passed:'符合',failed:'不符合',blocked:'待核实'} as const;
const decisions={accept:'报告已接受',supplement:'需要补充报告',rework:'需要重新核对'} as const;
const sameReference=(left:VerificationEvidenceRef,right:VerificationEvidenceRef)=>
  left.kind===right.kind && left.id===right.id && left.locator===right.locator;

function validItems(assessment:VerificationAssessment,contract:VerificationContract) {
  const ids=new Set(contract.criteria.map(criterion=>criterion.id));
  const unknown=assessment.items.filter(item=>item.verdict==='unknown').map(item=>item.criterionId);
  const outcome=assessment.items.some(item=>item.verdict==='not_met')?'failed':unknown.length?'blocked':'passed';
  return assessment.items.length===ids.size && new Set(assessment.items.map(item=>item.criterionId)).size===ids.size &&
    assessment.items.every(item=>ids.has(item.criterionId) && Object.hasOwn(verdicts,item.verdict)) &&
    assessment.outcome===outcome && assessment.unknownCriterionIds.length===unknown.length &&
    new Set(assessment.unknownCriterionIds).size===unknown.length && assessment.unknownCriterionIds.every(id=>unknown.includes(id));
}

function AssessmentSummary({assessment,label}:{assessment:VerificationAssessment;label:string}) {
  const failed=assessment.items.filter(item=>item.verdict==='not_met').length;
  const unknown=assessment.items.filter(item=>item.verdict==='unknown').length;
  return <div className="cc-verification-summary" data-verification-outcome={assessment.outcome}>
    <span>{label}</span><strong>{outcomes[assessment.outcome]}</strong>
    <small>{failed>0 && `${failed} 项不符合`}{failed>0 && unknown>0 && ' · '}{unknown>0 && `${unknown} 项待核实`}
      {!failed && !unknown && '全部判据符合'}</small>
  </div>;
}

function AssessmentItem({item,name,labels}: {
  item?:Readonly<VerificationAssessmentItem>;name:string;labels:readonly VerificationEvidenceLabel[];
}) {
  const refs=item?.evidenceRefs??[];
  // Deliberately do not fall back to an id, locator, digest, or guessed URL.
  const resolved=refs.map(reference=>labels.find(entry=>sameReference(entry.reference,reference))?.label.trim());
  const unavailable=resolved.filter(label=>!label).length;
  return <div className="cc-verification-assessment">
    <div className="cc-verification-assessor"><strong>{name}</strong>
      <span className="cc-verification-verdict" data-verdict={item?.verdict??'unrecorded'}>{item?verdicts[item.verdict]:'尚未记录'}</span></div>
    {item && <p>{item.rationale}</p>}
    {resolved.some(Boolean) && <ul className="cc-verification-references" aria-label={name+'引用的材料'}>
      {resolved.map((label,index)=>label?<li key={index}>{label}</li>:null)}</ul>}
    {unavailable>0 && <small>依据来源尚未核实</small>}
  </div>;
}

/** Read-only detail: object findings, report acceptance and task delivery remain separate facts. */
export function VerificationDetails({contract,report,review,authorName,reviewerName,evidenceLabels=[]}:VerificationDetailsProps) {
  if(!contract || contract.policy!=='verification-v1')return null;
  const reportMatches=!!report && report.childId===contract.childId && report.contractKey===contract.key &&
    report.contractDigest===contract.digest && validItems(report.assessment,contract);
  const visibleReport=reportMatches?report:undefined;
  const reviewMatches=!!review && !!visibleReport && review.childId===contract.childId && review.contractKey===contract.key &&
    review.contractDigest===contract.digest && review.reportRevision===visibleReport.reportRevision &&
    review.reportDigest===visibleReport.digest && validItems(review.assessment,contract);
  const visibleReview=reviewMatches?review:undefined;
  return <section className="cc-verification-details" aria-label="核验判据与证据">
    <h4>逐项核验</h4>
    <dl className="cc-verification-subject">
      <dt>核验对象</dt><dd>{contract.subject}</dd>
      <dt>材料版本</dt><dd>{contract.sourceVersion}</dd>
      <dt>判据版本</dt><dd>第 {contract.revision} 版 · {contract.criteria.length} 项必需判据</dd>
    </dl>
    {visibleReport && <AssessmentSummary assessment={visibleReport.assessment} label="作者对核验对象的结论"/>}
    {visibleReview && <AssessmentSummary assessment={visibleReview.assessment} label="负责人对核验对象的结论"/>}
    {!!report && !reportMatches && <p className="cc-verification-unavailable">报告的判据或版本与此核验对象不一致，逐项结果待核实。</p>}
    {!!review && !reviewMatches && <p className="cc-verification-unavailable">负责人的核对记录未对应这份报告，验收决定待核实。</p>}
    <ol className="cc-verification-criteria">
      {contract.criteria.map((criterion,index)=>{
        const author=visibleReport?.assessment.items.find(item=>item.criterionId===criterion.id);
        const reviewer=visibleReview?.assessment.items.find(item=>item.criterionId===criterion.id);
        return <li key={criterion.id}>
          <h5><span>{index+1}.</span> {criterion.description}</h5>
          <div className="cc-verification-assessments">
            <AssessmentItem item={author} name={authorName?'作者 · '+authorName:'作者'} labels={evidenceLabels}/>
            {visibleReview && <AssessmentItem item={reviewer} name={reviewerName?'负责人 · '+reviewerName:'负责人'} labels={evidenceLabels}/>}
          </div>
          {author && reviewer && author.verdict!==reviewer.verdict && <small className="cc-verification-disagreement">作者与负责人判断不同，双方依据均保留。</small>}
        </li>;
      })}
    </ol>
    <div className="cc-verification-review">
      <strong>{visibleReview?decisions[visibleReview.decision]:review?'验收记录待核实':visibleReport?'等待负责人核对':'等待作者提交逐项结果'}</strong>
      {visibleReview && <p>决定依据：{visibleReview.reason}</p>}
      <small>报告接受不代表核验对象符合，也不等于原任务已交付。</small>
    </div>
  </section>;
}
